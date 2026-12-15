from __future__ import annotations

import ctypes
import itertools
import logging
import math
import queue
import sys
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future
from ctypes import wintypes
from dataclasses import dataclass, field
from enum import IntEnum, StrEnum
from pathlib import Path
from typing import Any

from ..backends.base import DEFAULT_STATE_TRANSITION_TIMEOUT_US, CommunicationError, EtherCatBackend
from ..backends.pysoem_backend import BusInitializationRequired, PysoemBackend
from ..infrastructure.frame_capture import FrameCapture
from ..models import EtherCatState, ProcessDataSnapshot, SlaveInfo


logger = logging.getLogger(__name__)


class _WindowsCycleWait:
    def __init__(self) -> None:
        kernel = self._kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        handle, dword, boolean = wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL
        ptr = ctypes.c_void_p
        signatures = (
            ("CreateWaitableTimerExW", handle, [ptr, wintypes.LPCWSTR, dword, dword]),
            ("CreateEventW", handle, [ptr, boolean, boolean, wintypes.LPCWSTR]),
            ("SetWaitableTimer", boolean, [handle, ctypes.POINTER(ctypes.c_int64), wintypes.LONG, ptr, ptr, boolean]),
            ("WaitForMultipleObjects", dword, [dword, ctypes.POINTER(handle), boolean, dword]),
            ("SetEvent", boolean, [handle]),
            ("CloseHandle", boolean, [handle]),
        )
        for name, result, args in signatures:
            function = getattr(kernel, name)
            function.restype, function.argtypes = result, args
        self._event = kernel.CreateEventW(None, False, False, None)
        if not self._event:
            raise ctypes.WinError(ctypes.get_last_error())
        # CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, SYNCHRONIZE | TIMER_MODIFY_STATE
        self._timer = kernel.CreateWaitableTimerExW(None, None, 2, 0x00100002)
        if not self._timer:
            error = ctypes.get_last_error()
            kernel.CloseHandle(self._event)
            raise ctypes.WinError(error)
        self._handles = (handle * 2)(self._event, self._timer)

    def wait(self, remaining: float) -> None:
        due = ctypes.c_int64(-max(1, math.ceil(remaining * 10_000_000)))
        if not self._kernel.SetWaitableTimer(self._timer, ctypes.byref(due), 0, None, None, False):
            raise ctypes.WinError(ctypes.get_last_error())
        if self._kernel.WaitForMultipleObjects(2, self._handles, False, 0xFFFFFFFF) not in (0, 1):
            raise ctypes.WinError(ctypes.get_last_error())

    def wake(self) -> None:
        self._kernel.SetEvent(self._event)

    def close(self) -> None:
        self._kernel.CloseHandle(self._timer)
        self._kernel.CloseHandle(self._event)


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
        trace_dir: Path | None = None,
    ) -> None:
        self._backend_factory = backend_factory
        self._tasks: queue.PriorityQueue[_Task] = queue.PriorityQueue(maxsize=queue_limit)
        self._events: queue.SimpleQueue[WorkerEvent] = queue.SimpleQueue()
        # Process data is display state; only the newest pending cycle is useful.
        self._process_data_lock = threading.Lock()
        self._latest_process_data: WorkerEvent | None = None
        self._stop = threading.Event()
        self._seq = itertools.count()
        self._thread = threading.Thread(target=self._run, name="EtherCAT Worker", daemon=True)
        self._backend: EtherCatBackend | None = None
        self._cycle_period = 0.0
        self._cycle_timer = None
        self._cycle_wait: _WindowsCycleWait | None = None
        self._cycle_wait_lock = threading.Lock()
        self._cycle_timeout_us = 2000
        self._next_cycle = 0.0
        self._max_consecutive_errors = 5
        self._needs_safe_state = False
        self._cleanup_position: int | None = None
        self._cycle_session_id: int | None = None
        self._cycle_positions: set[int] = set()
        self._next_state_check = 0.0
        self._state = WorkerState.STARTING
        self._startup: Future[None] = Future()
        self._trace_dir = trace_dir
        self._capture: FrameCapture | None = None
        self._trace_task: dict | None = None
        self._trace_cycle_id: int | None = None
        self._trace_cycle_seq = 0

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
        else:
            self._wake_cycle_wait()
        return future

    def start_cycle(
        self,
        period_ms: float,
        timeout_us: int,
        max_consecutive_errors: int = 5,
        *,
        event_session_id: int | None = None,
    ) -> Future[Any]:
        return self.submit(
            "__start_cycle__",
            period_ms,
            timeout_us,
            max_consecutive_errors,
            priority=Priority.CONTROL,
            event_session_id=event_session_id,
        )

    def stop_cycle(self, *, event_session_id: int | None = None) -> Future[Any]:
        return self.submit(
            "__stop_cycle__", priority=Priority.CONTROL, event_session_id=event_session_id
        )

    def poll_events(self, limit: int = 100) -> list[WorkerEvent]:
        result: list[WorkerEvent] = []
        for _ in range(limit):
            try:
                result.append(self._events.get_nowait())
            except queue.Empty:
                break
        if len(result) < limit:
            with self._process_data_lock:
                if self._latest_process_data is not None:
                    result.append(self._latest_process_data)
                    self._latest_process_data = None
        backend = self._backend
        if len(result) < limit and isinstance(backend, PysoemBackend):
            remaining = limit - len(result)
            if backend.rust_engine:
                result.extend(WorkerEvent(kind, payload, session_id)
                              for kind, payload, session_id in backend.poll_events_with_session(remaining))
            else:
                result.extend(WorkerEvent(kind, data, self._cycle_session_id)
                              for kind, data in backend.poll_events(remaining))
        return result

    def clear_backend_events(self) -> None:
        backend = self._backend
        if isinstance(backend, PysoemBackend):
            backend.clear_pending_events()

    def _publish_process_data(self, snapshot: ProcessDataSnapshot, session_id: int | None) -> None:
        with self._process_data_lock:
            self._latest_process_data = WorkerEvent("process_data", snapshot, session_id)

    def shutdown(self, timeout: float = 5.0) -> bool:
        self._state = WorkerState.STOPPING
        self._stop.set()
        try:
            self._tasks.put_nowait(_Task(-1, next(self._seq), None, Future(), "__wake__"))
        except queue.Full:
            pass
        self._wake_cycle_wait()
        self._thread.join(timeout)
        return not self._thread.is_alive()

    @staticmethod
    def _configure_cycle(
        backend: EtherCatBackend, period_ms: float, timeout_us: int, max_consecutive_errors: int,
        *, position: int | None = None,
    ) -> tuple[float, int, int, list[SlaveInfo], ProcessDataSnapshot]:
        if period_ms <= 0:
            raise ValueError("Cycle period must be positive")
        if position is None:
            backend.request_state(None, EtherCatState.SAFE_OP, DEFAULT_STATE_TRANSITION_TIMEOUT_US, process_data=False)
        else:
            message = "请先将全部从站切换到 SAFE-OP"
            if not backend.pdo_mapped:
                raise BusInitializationRequired(message)
            try:
                slaves = backend.read_states()
            except CommunicationError as exc:
                raise BusInitializationRequired(message) from exc
            if any(slave.position != position and (
                slave.state not in (EtherCatState.SAFE_OP, EtherCatState.OP) or slave.state_error
                or (slave.raw_state or 0) & 0x10 or slave.al_status
            ) for slave in slaves):
                raise BusInitializationRequired(message)
        first_snapshot = backend.exchange_process_data(timeout_us)
        slaves = backend.request_state(position, EtherCatState.OP, DEFAULT_STATE_TRANSITION_TIMEOUT_US, process_data=True)
        return period_ms / 1000.0, timeout_us, max_consecutive_errors, slaves, first_snapshot

    @staticmethod
    def _disable_cycle(backend: EtherCatBackend, position: int | None = None) -> object:
        for slave in backend.read_states():
            if position is not None and position != slave.position:
                continue
            # SAFE-OP + ERROR is already safe. Do not acknowledge its fault
            # during cleanup; keep the AL code available until a user request.
            if slave.state is EtherCatState.SAFE_OP and (slave.raw_state or 0) & 0x10:
                continue
            backend.request_state(slave.position, EtherCatState.SAFE_OP, DEFAULT_STATE_TRANSITION_TIMEOUT_US)
        return backend.read_states()

    def _start_cycle_timer(self) -> None:
        if sys.platform == "win32":
            winmm = ctypes.WinDLL("winmm")
            if winmm.timeBeginPeriod(1) == 0:
                self._cycle_timer = winmm
            else:
                logger.warning("Could not request 1 ms Windows timer resolution")
            if sys.getwindowsversion().build >= 17134:
                with self._cycle_wait_lock:
                    self._cycle_wait = _WindowsCycleWait()

    def _wake_cycle_wait(self) -> None:
        with self._cycle_wait_lock:
            if self._cycle_wait is not None:
                self._cycle_wait.wake()

    def _stop_cycle_timer(self) -> None:
        self._cycle_period = 0.0
        with self._cycle_wait_lock:
            if self._cycle_wait is not None:
                self._cycle_wait.close()
                self._cycle_wait = None
        if self._cycle_timer is not None:
            self._cycle_timer.timeEndPeriod(1)
            self._cycle_timer = None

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

    def _trace_cycle_stop(self) -> None:
        if self._capture is not None and self._trace_cycle_id is not None:
            self._capture.record({"type": "cycle_stop", "cycle_id": self._trace_cycle_id,
                                  "mono_ns": time.perf_counter_ns()})
        self._trace_cycle_id = None

    def _execute(self, task: _Task) -> None:
        if self._backend is None or not task.future.set_running_or_notify_cancel():
            return
        if isinstance(self._backend, PysoemBackend):
            self._backend.set_event_session(task.event_session_id)
        if self._trace_dir is not None:
            operation_id, method = task.trace_operation or (
                f"internal:{task.sequence}", task.operation if isinstance(task.operation, str) else "worker_task",
            )
            self._trace_begin(task.sequence, task.event_session_id, operation_id, method)
        try:
            self._state = WorkerState.BUSY
            if task.operation == "__start_cycle__":
                result = self._configure_cycle(self._backend, *task.args, **task.kwargs)
                (
                    self._cycle_period,
                    self._cycle_timeout_us,
                    self._max_consecutive_errors,
                    slaves,
                    first_snapshot,
                ) = result
                self._start_cycle_timer()
                self._needs_safe_state = True
                self._cleanup_position = None
                self._cycle_session_id = task.event_session_id
                self._next_cycle = time.perf_counter()
                self._next_state_check = self._next_cycle + 0.1
                self._cycle_positions = {s.position for s in slaves if s.state is EtherCatState.OP}
                self._publish_process_data(first_snapshot, task.event_session_id)
                self._events.put(WorkerEvent("cycle_started", slaves, task.event_session_id))
                if self._capture is not None:
                    self._trace_cycle_id = task.sequence
                    self._trace_cycle_seq = 0
                    self._capture.record({"type": "cycle_start", "cycle_id": task.sequence,
                                          "period_ns": round(self._cycle_period * 1e9),
                                          "session_id": task.event_session_id, "mono_ns": time.perf_counter_ns()})
            elif task.operation == "__request_op__":
                if not self._cycle_period:
                    raise BusInitializationRequired("请先将全部从站切换到 SAFE-OP")
                result = self._backend.request_state(
                    task.args[0], EtherCatState.OP, DEFAULT_STATE_TRANSITION_TIMEOUT_US,
                    process_data=True, mapped_only=True,
                )
                self._cycle_positions.update(slave.position for slave in result if slave.state is EtherCatState.OP)
            elif task.operation == "__stop_cycle__":
                self._stop_cycle_timer()
                result = self._disable_cycle(self._backend, self._cleanup_position)
                self._needs_safe_state = False
                self._events.put(WorkerEvent("cycle_stopped", result, self._cycle_session_id))
                self._cycle_session_id = None
            elif callable(task.operation):
                result = task.operation(self._backend, *task.args, **task.kwargs)
            elif task.operation == "__wake__":
                result = None
            else:
                result = getattr(self._backend, task.operation)(*task.args, **task.kwargs)
            task.future.set_result(result)
        except BaseException as exc:
            if task.operation == "__start_cycle__" and self._backend.connected and not isinstance(exc, BusInitializationRequired):
                self._stop_cycle_timer()
                self._cleanup_position = task.kwargs.get("position")
                try:
                    self._disable_cycle(self._backend, self._cleanup_position)
                    self._needs_safe_state = False
                    # The command lane publishes the failed start and its states.
                    # A later slaves_changed event would clear that failure.
                except Exception:
                    self._needs_safe_state = True
            elif task.operation == "__stop_cycle__":
                self._stop_cycle_timer()
                self._needs_safe_state = self._backend.connected
            task.future.set_exception(exc)
            # The command response reports this failure to its caller.
        finally:
            if self._trace_dir is not None:
                if not self._cycle_period and self._trace_cycle_id is not None:
                    self._trace_cycle_stop()
                self._trace_end(disconnected=not self._backend.connected)
                self._trace_task = None
            if self._state is WorkerState.BUSY:
                self._state = WorkerState.READY

    def _run_cycle(self) -> None:
        assert self._backend is not None
        capture = self._capture
        if capture is not None:
            started_ns = time.perf_counter_ns()
            period_ns = round(self._cycle_period * 1e9)
            snapshot = None
        try:
            snapshot = self._backend.exchange_process_data(self._cycle_timeout_us)
            self._publish_process_data(snapshot, self._cycle_session_id)
            if time.perf_counter() >= self._next_state_check:
                slaves = self._backend.read_states()
                self._next_state_check = time.perf_counter() + 0.1
                for slave in slaves:
                    if slave.position in self._cycle_positions and (
                        slave.state is not EtherCatState.OP
                        or (slave.raw_state or 0) & 0x10
                        or slave.al_status
                    ):
                        raise RuntimeError(
                            f"从站 {slave.position} 已退出正常 OP："
                            f"AL state 0x{(slave.raw_state or int(slave.state)):02X}, "
                            f"AL code 0x{slave.al_status:04X}"
                        )
            if snapshot.consecutive_errors >= self._max_consecutive_errors:
                self._stop_cycle_timer()
                try:
                    slaves = self._disable_cycle(self._backend)
                    self._needs_safe_state = False
                    self._events.put(WorkerEvent("slaves_changed", slaves, self._cycle_session_id))
                except Exception:
                    pass
                self._events.put(WorkerEvent("cycle_fault", snapshot, self._cycle_session_id))
                self._cycle_session_id = None
        except BaseException as exc:
            self._stop_cycle_timer()
            try:
                slaves = self._disable_cycle(self._backend)
                self._needs_safe_state = False
                self._events.put(WorkerEvent("slaves_changed", slaves, self._cycle_session_id))
            except Exception:
                pass
            self._events.put(WorkerEvent("cycle_fault", exc, self._cycle_session_id))
            self._cycle_session_id = None
        finally:
            if capture is not None:
                self._trace_cycle_seq += 1
                capture.record({
                    "type": "cycle", "cycle_id": self._trace_cycle_id, "cycle_seq": self._trace_cycle_seq,
                    "period_ns": period_ns, "scheduled_ns": round(self._next_cycle * 1e9),
                    "start_ns": started_ns, "end_ns": time.perf_counter_ns(),
                    "actual_wkc": snapshot.actual_wkc if snapshot is not None else None,
                    "expected_wkc": snapshot.expected_wkc if snapshot is not None else None,
                })
                if not self._cycle_period:
                    self._trace_cycle_stop()

    def _run(self) -> None:
        try:
            self._backend = self._backend_factory()
            if self._trace_dir is not None and isinstance(self._backend, PysoemBackend):
                self._backend.on_trace_connect = self._trace_connect
        except BaseException as exc:
            self._state = WorkerState.EXITED
            self._startup.set_exception(exc)
            self._events.put(WorkerEvent("worker_fatal", exc))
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
        self._events.put(WorkerEvent("ready", None))
        try:
            while not self._stop.is_set():
                # A late PDO exchange must never starve stop/control work. Since the
                # queue is priority ordered, a control task (if present) is always first.
                try:
                    control = self._tasks.get_nowait()
                except queue.Empty:
                    control = None
                if control is not None:
                    if control.priority <= int(Priority.CONTROL):
                        self._execute(control)
                        continue
                    self._tasks.put(control)
                now = time.perf_counter()
                if self._cycle_period and now >= self._next_cycle:
                    self._run_cycle()
                    next_cycle = self._next_cycle + self._cycle_period
                    now = time.perf_counter()
                    self._next_cycle = next_cycle if next_cycle > now else now + self._cycle_period
                    continue
                timeout = 0.05
                if self._cycle_period:
                    timeout = max(0.0, min(timeout, self._next_cycle - now))
                try:
                    task = self._tasks.get_nowait() if self._cycle_wait else self._tasks.get(timeout=timeout)
                except queue.Empty:
                    if self._cycle_wait is not None:
                        self._cycle_wait.wait(self._next_cycle - time.perf_counter())
                    continue
                self._execute(task)
        except OSError as exc:
            self._events.put(WorkerEvent("worker_fatal", exc))
        finally:
            self._stop_cycle_timer()
            if self._capture is not None:
                self._trace_cycle_stop()
                sequence = next(self._seq)
                self._trace_begin(sequence, None, f"internal:{sequence}", "worker_shutdown")
            if self._backend.connected:
                try:
                    if self._needs_safe_state:
                        try:
                            self._disable_cycle(self._backend, self._cleanup_position)
                        except Exception as exc:
                            self._events.put(WorkerEvent("error", exc))
                    self._backend.disconnect()
                except Exception as exc:
                    self._events.put(WorkerEvent("error", exc))
            if self._capture is not None:
                self._trace_end(disconnected=True)
            self._events.put(WorkerEvent("stopped", None))
            self._state = WorkerState.EXITED
