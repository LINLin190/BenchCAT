from __future__ import annotations

import itertools
import logging
import queue
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future
from dataclasses import dataclass, field
from enum import IntEnum, StrEnum
from pathlib import Path
from typing import Any

from ..backends.base import EtherCatBackend
from ..backends.ethercat_backend import EthercatBackend
from ..infrastructure.frame_capture import FrameCapture

logger = logging.getLogger(__name__)


class Priority(IntEnum):
    CONTROL = 10
    NORMAL = 20
    WATCH = 50


class WorkerState(StrEnum):
    STARTING = "starting"
    READY = "ready"
    BUSY = "busy"
    STALLED = "stalled"
    STOPPING = "stopping"
    EXITED = "exited"


@dataclass(frozen=True, slots=True)
class WorkerEvent:
    kind: str
    payload: Any
    session_id: int | None = None


@dataclass(order=True, slots=True)
class _Task:
    priority: int
    sequence: int
    event_session_id: int | None = field(compare=False)
    future: Future[Any] = field(compare=False)
    operation: str | Callable[[EtherCatBackend], Any] = field(compare=False)
    args: tuple[Any, ...] = field(compare=False, default=())
    kwargs: dict[str, Any] = field(compare=False, default_factory=dict)
    trace_operation: tuple[str, str] | None = field(compare=False, default=None)


class EtherCatWorker:
    """The sole owner and scheduler of all calls made against one backend/master."""

    def __init__(
        self, backend_factory: Callable[[], EtherCatBackend], *, queue_limit: int = 32,
        trace_dir: Path | None = None, events_ready: threading.Event | None = None,
    ) -> None:
        self._backend_factory = backend_factory
        self._tasks: queue.PriorityQueue[_Task] = queue.PriorityQueue(maxsize=queue_limit)
        self._events: queue.SimpleQueue[WorkerEvent] = queue.SimpleQueue()
        self._events_ready = events_ready
        self._stop = threading.Event()
        self._seq = itertools.count()
        self._thread = threading.Thread(target=self._run, name="EtherCAT Worker", daemon=True)
        self._backend: EtherCatBackend | None = None
        self._state = WorkerState.STARTING
        self._startup: Future[None] = Future()
        self._trace_dir = trace_dir
        self._capture: FrameCapture | None = None
        self._trace_task: dict | None = None

    @property
    def state(self) -> WorkerState:
        return self._state

    @property
    def queue_depth(self) -> int:
        return self._tasks.qsize()

    def mark_stalled(self) -> None:
        self._state = WorkerState.STALLED

    @property
    def is_alive(self) -> bool:
        return self._thread.is_alive()

    def start(self) -> None:
        if not self._thread.is_alive():
            self._thread.start()

    def wait_ready(self, timeout_s: float) -> None:
        self._startup.result(timeout=timeout_s)

    def submit(
        self,
        operation: str | Callable[[EtherCatBackend], Any],
        *args: Any,
        priority: Priority = Priority.NORMAL,
        event_session_id: int | None = None,
        trace_operation: tuple[str, str] | None = None,
        **kwargs: Any,
    ) -> Future[Any]:
        future: Future[Any] = Future()
        if self._stop.is_set() or not self._thread.is_alive():
            future.set_exception(RuntimeError("EtherCAT Worker is not running"))
            return future
        if self._state is WorkerState.STALLED:
            future.set_exception(RuntimeError("EtherCAT Worker is stalled"))
            return future
        try:
            self._tasks.put_nowait(
                _Task(int(priority), next(self._seq), event_session_id, future, operation, args, kwargs, trace_operation)
            )
        except queue.Full:
            future.set_exception(RuntimeError("EtherCAT hardware queue is full"))
        return future

    def _publish_event(self, event: WorkerEvent) -> None:
        self._events.put(event)
        if self._events_ready is not None:
            self._events_ready.set()

    def poll_events(self, limit: int = 100) -> list[WorkerEvent]:
        result: list[WorkerEvent] = []
        for _ in range(limit):
            try:
                result.append(self._events.get_nowait())
            except queue.Empty:
                break
        backend = self._backend
        if len(result) < limit and isinstance(backend, EthercatBackend):
            remaining = limit - len(result)
            result.extend(WorkerEvent(kind, payload, session_id)
                          for kind, payload, session_id in backend.poll_events_with_session(remaining))
        return result

    def clear_backend_events(self) -> None:
        backend = self._backend
        if isinstance(backend, EthercatBackend):
            backend.clear_pending_events()

    def shutdown(self, timeout: float = 5.0) -> bool:
        self._state = WorkerState.STOPPING
        self._stop.set()
        try:
            self._tasks.put_nowait(_Task(-1, next(self._seq), None, Future(), "__wake__"))
        except queue.Full:
            # A full queue already wakes get(); _stop is checked before executing the item.
            pass
        self._thread.join(timeout)
        return not self._thread.is_alive()

    def _trace_begin(self, sequence: int, session_id: int | None, operation_id: str, method: str) -> None:
        self._trace_task = {
            "type": "operation_start", "task_seq": sequence, "session_id": session_id,
            "operation_id": operation_id, "method": method, "mono_ns": time.perf_counter_ns(),
        }
        if self._capture is not None:
            self._capture.record(self._trace_task)

    def _trace_end(self, *, disconnected: bool) -> None:
        if self._capture is not None and self._trace_task is not None:
            self._capture.record({"type": "operation_end", "task_seq": self._trace_task["task_seq"],
                                  "mono_ns": time.perf_counter_ns()})
        if disconnected and self._capture is not None:
            self._capture.stop()
            self._capture = None

    def _trace_connect(self, adapter: str) -> None:
        assert self._trace_dir is not None
        self._trace_end(disconnected=True)
        capture = FrameCapture(self._trace_dir, adapter)
        if capture.start():
            self._capture = capture
            if self._trace_task is not None:
                capture.record(self._trace_task)

    def _execute(self, task: _Task) -> None:
        if self._backend is None or not task.future.set_running_or_notify_cancel():
            return
        if isinstance(self._backend, EthercatBackend):
            self._backend.set_event_session(task.event_session_id)
        if self._trace_dir is not None:
            operation_id, method = task.trace_operation or (
                f"internal:{task.sequence}", task.operation if isinstance(task.operation, str) else "worker_task",
            )
            self._trace_begin(task.sequence, task.event_session_id, operation_id, method)
        try:
            self._state = WorkerState.BUSY
            if callable(task.operation):
                result = task.operation(self._backend, *task.args, **task.kwargs)
            else:
                result = getattr(self._backend, task.operation)(*task.args, **task.kwargs)
            task.future.set_result(result)
        except BaseException as exc:
            task.future.set_exception(exc)
            # The command response reports this failure to its caller.
        finally:
            if self._trace_dir is not None:
                self._trace_end(disconnected=not self._backend.connected)
                self._trace_task = None
            if self._state is WorkerState.BUSY:
                self._state = WorkerState.READY

    def _run(self) -> None:
        try:
            self._backend = self._backend_factory()
            if isinstance(self._backend, EthercatBackend):
                self._backend.events_ready = self._events_ready
                if self._trace_dir is not None:
                    self._backend.on_trace_connect = self._trace_connect
        except BaseException as exc:
            self._state = WorkerState.EXITED
            self._startup.set_exception(exc)
            self._publish_event(WorkerEvent("worker_fatal", exc))
            while True:
                try:
                    task = self._tasks.get_nowait()
                except queue.Empty:
                    break
                if not task.future.done():
                    task.future.set_exception(RuntimeError(f"EtherCAT Worker failed to start: {exc}"))
            return
        self._state = WorkerState.READY
        self._startup.set_result(None)
        self._publish_event(WorkerEvent("ready", None))
        try:
            while not self._stop.is_set():
                task = self._tasks.get()
                if self._stop.is_set():
                    break
                self._execute(task)
        except OSError as exc:
            self._publish_event(WorkerEvent("worker_fatal", exc))
        finally:
            if self._capture is not None:
                sequence = next(self._seq)
                self._trace_begin(sequence, None, f"internal:{sequence}", "worker_shutdown")
            if self._backend.connected:
                try:
                    self._backend.disconnect()
                except Exception as exc:
                    self._publish_event(WorkerEvent("error", exc))
            if self._capture is not None:
                self._trace_end(disconnected=True)
            self._publish_event(WorkerEvent("stopped", None))
            self._state = WorkerState.EXITED
