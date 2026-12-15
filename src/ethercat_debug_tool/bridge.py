from __future__ import annotations

import dataclasses
import hashlib
import itertools
import json
import logging
import os
import queue
import re
import sys
import threading
import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from datetime import UTC, datetime
from enum import Enum
from pathlib import Path
from typing import Any

from .al_status import al_status_info
from .backends.base import DEFAULT_STATE_TRANSITION_TIMEOUT_US, CommunicationError
from .backends.mock import MockBackend
from .backends.pysoem_backend import (
    AlControlWriteError,
    BusInitializationRequired,
    PysoemBackend,
    ReconfigResult,
    StateReadFailure,
    StateRequestFailure,
    StateTransitionTimeoutError,
    TopologyChangedError,
    al_state_reached,
)
from .backends.rust_bus import (
    RustAlError,
    RustLayoutError,
    RustNotConfigured,
    RustNotInCycle,
    RustNotSent,
    RustOutputLength,
    RustStationAddressError,
    RustTransitionTimeout,
    RustUnconfirmed,
    RustUnsupportedLayoutError,
)
from .command_registry import CommandSpec, load_command_registry
from .esc_profiles.profiles import ProfileRegistry
from .esi import EsiParser
from .esi.config_editor import EsiConfigSaveError, save_config_data
from .framing import FrameError, IncrementalFrameReader, write_frame
from .infrastructure import AuditLogger, default_audit_path
from .infrastructure.frame_capture import trace_directory
from .infrastructure.library_index import LibraryIndex, default_library_index_path
from .master_state import MasterStateMachine, StaleMasterSession
from .models import AccessSemantics, BackendMode, EtherCatState, OperationProgress, PdoDirection, SlaveInfo
from .services.eeprom_service import EepromService, compare_images
from .services.manual_service import manual_references
from .services.register_service import RegisterService, RegisterWritePlan, ResetService
from .sii.generator import SiiGenerationReport, SiiGenerator
from .sii.layout import image_layout
from .sii.parser import SiiParser, crc8, inspect_sii_header, validate_eeprom_range
from .worker import EtherCatWorker
from .worker.ethercat_worker import Priority, WorkerState

AUTO_SCAN_ADAPTER_TIMEOUT_S = 4.0
MAX_STORED_ESI_DOCUMENTS = 64
MAX_STORED_SII_TARGETS = 64
MAX_STORED_WRITE_PLANS = 64
MAX_STORED_LIBRARY_SOURCES = 256
PROCESS_DATA_UI_INTERVAL_S = 0.1
EEPROM_PROGRESS_UI_INTERVAL_S = 0.1
MANUAL_STATE_REQUEST_TIMEOUT_US = 2_000_000
RUST_HARDWARE_COMMANDS = frozenset({
    "enumerate_adapters", "auto_scan", "connect", "disconnect", "scan", "read_states",
    "register_read", "register_raw_read", "register_snapshot", "register_watch",
    "register_prepare_write", "register_execute_write", "register_raw_write", "register_reset",
    "eeprom_read", "eeprom_header", "eeprom_capacity", "eeprom_backup", "eeprom_flash", "eeprom_restore",
    "clear_error", "reconfig", "recover", "request_state", "stop_cycle", "set_output",
    "sdo_read", "sdo_write", "object_dictionary", "pdo_mapping",
})
RUST_SESSION_MESSAGE = "Rust 引擎暂不支持此操作，请断开后用原引擎重新连接"
RUST_STOP_FOR_SAFE_OP = "请先将该从站切换到 SAFE-OP"
RUST_WHOLE_CYCLE_FAULT = "周期通信已中断，无法继续交换数据。请刷新从站状态后再操作。"
logger = logging.getLogger(__name__)


def _find_exception(exc: BaseException, types: type[BaseException] | tuple[type[BaseException], ...]) -> BaseException | None:
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, types):
            return current
        stored = getattr(current, "cause", None)
        if isinstance(stored, BaseException) and id(stored) not in seen:
            current = stored
            continue
        current = current.__cause__ if current.__cause__ is not None else current.__context__
    return None


def _rust_layout_message(exc: BaseException, position: int | None = None) -> str:
    if position is None:
        position = getattr(exc, "position", None)
    if position is None:
        return str(exc)
    return f"从站 {position}：无法确认输入和输出配置，未能切换到 SAFE-OP。"


def _rust_unsupported_layout_message(exc: BaseException, position: int | None = None) -> str:
    if position is None:
        position = getattr(exc, "position", None)
    if position is None:
        return str(exc)
    return f"从站 {position} 的过程数据配置暂不受支持。"


def _rust_cycle_fault_message(payload: Any) -> str:
    if isinstance(payload, dict):
        positions = payload.get("positions") or []
        if positions:
            return "；".join(
                f"从站 {int(position)} 的周期通信已中断，其他从站继续运行。请刷新从站状态后再操作。"
                for position in positions
            )
        return RUST_WHOLE_CYCLE_FAULT
    if isinstance(payload, str):
        return payload
    return RUST_WHOLE_CYCLE_FAULT


def _default_esi_library_path() -> Path | None:
    configured = os.environ.get("BENCHCAT_ESI_LIBRARY")
    if configured:
        return Path(configured).resolve()
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "xml列表"
        if candidate.is_dir():
            return candidate
    return None


def _json_value(value: Any) -> Any:
    if isinstance(value, BaseException):
        return str(value)
    if dataclasses.is_dataclass(value):
        return {field.name: _json_value(getattr(value, field.name)) for field in dataclasses.fields(value)}
    if isinstance(value, bytes):
        return value.hex(" ").upper()
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, dict):
        return {str(key): _json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_json_value(item) for item in value]
    return value


def _ordered_adapters(adapters: list[Any], preferred_adapter: str = "") -> list[Any]:
    virtual = re.compile(r"\b(wan miniport|wi-?fi|wireless|loopback|vmware|virtual|wintun|tunnel)\b", re.I)
    ethernet = re.compile(r"\b(ethernet|gbe|gigabit|i21\d|realtek|ethercat)\b", re.I)

    def adapter_priority(item: Any) -> int:
        description = str(getattr(item, "description", ""))
        if virtual.search(description):
            return 2
        if ethernet.search(description):
            return 0
        return 1

    ordered = sorted(adapters, key=adapter_priority)
    preferred = next((item for item in adapters if item.name == preferred_adapter), None)
    if preferred is not None:
        ordered = [preferred, *(item for item in ordered if item.name != preferred_adapter)]
    return ordered


def _scan_adapter(
    backend: Any,
    adapter_name: str,
    on_discovered: Callable[[list[Any]], None] | None = None,
) -> tuple[dict[str, Any], list[Any]]:
    """Run one bounded-by-caller adapter attempt and leave it connected only on success."""
    started = time.perf_counter()
    attempt: dict[str, Any] = {"adapter": adapter_name, "slave_count": 0}
    slaves: list[Any] = []
    if backend.connected:
        backend.disconnect()
    try:
        backend.connect(adapter_name)
        slaves = (
            list(backend.scan(on_discovered))
            if on_discovered is not None
            else list(backend.scan())
        )
        attempt["slave_count"] = len(slaves)
    except Exception as exc:
        attempt["error"] = str(exc)
    finally:
        if not slaves and backend.connected:
            try:
                backend.disconnect()
            except Exception as exc:
                attempt["disconnect_error"] = str(exc)
        attempt["elapsed_ms"] = round((time.perf_counter() - started) * 1000)
    return attempt, slaves


def _connect_adapter(backend: Any, adapter: str) -> bool:
    backend.connect(adapter)
    return bool(getattr(backend, "rust_engine", False))


class JsonWriter:
    """Single-owner response-pipe writer with bounded, non-blocking producers."""

    def __init__(self, stream: Any | None = None, max_frame_bytes: int | None = None) -> None:
        self._stream = stream
        self._max_frame_bytes = max_frame_bytes or load_command_registry().max_frame_bytes
        self._queue: queue.PriorityQueue[tuple[int, int, dict[str, Any] | None]] = (
            queue.PriorityQueue(maxsize=128)
        )
        self._sequence = itertools.count()
        self._failed = threading.Event()
        self._error: BaseException | None = None
        self._thread: threading.Thread | None = None
        if stream is not None:
            self._thread = threading.Thread(
                target=self._run, name="Bridge response writer", daemon=True
            )
            self._thread.start()

    @property
    def failed(self) -> bool:
        return self._failed.is_set()

    @property
    def error(self) -> BaseException | None:
        return self._error

    def _run(self) -> None:
        assert self._stream is not None
        try:
            while True:
                _, _, message = self._queue.get()
                try:
                    if message is None:
                        return
                    write_frame(self._stream, message, self._max_frame_bytes)
                finally:
                    self._queue.task_done()
        except BaseException as exc:
            self._error = exc
            self._failed.set()
        finally:
            try:
                self._stream.close()
            except OSError:
                pass

    def send(self, message: dict[str, Any]) -> None:
        safe = _json_value(message)
        if self._stream is None:
            # Kept only as an injectable test sink. Production always supplies
            # the dedicated response pipe.
            return
        if self._failed.is_set():
            raise OSError(f"response pipe writer failed: {self._error}")
        is_heartbeat = safe.get("type") == "event" and safe.get("payload", {}).get("kind") == "heartbeat"
        item = (1 if is_heartbeat else 0, next(self._sequence), safe)
        try:
            if is_heartbeat:
                self._queue.put_nowait(item)
            else:
                self._queue.put(item, timeout=0.25)
        except queue.Full:
            if not is_heartbeat:
                raise RuntimeError("response pipe queue is full") from None

    def close(self, timeout: float = 1.0) -> None:
        if self._thread is None or self._failed.is_set():
            return
        try:
            self._queue.put((2, next(self._sequence), None), timeout=0.25)
        except queue.Full:
            return
        self._thread.join(timeout)

    def event(self, kind: str, payload: Any, session_id: int | None = None) -> None:
        event = {"kind": kind, "data": payload}
        if session_id is not None:
            event["session_id"] = session_id
        self.send({"type": "event", "payload": event})


class EepromExclusiveError(RuntimeError):
    """Raised when a hardware command is rejected during an EEPROM write/restore."""


class RustSessionError(PermissionError):
    pass


class RegisterWriteVerificationError(RuntimeError):
    """Readback confirmed a failed write, rather than an uncertain outcome."""


class StateRequestDisplayError(CommunicationError):
    """A state request failure phrased for the ordinary user notification."""

    def __init__(self, message: str, details: dict[str, Any] | None = None, operation_result: str = "failed") -> None:
        super().__init__(message)
        self.details = details
        self.operation_result = operation_result


_OPERATION_LABELS = {
    "enumerate_adapters": "检测网卡",
    "auto_scan": "自动扫描",
    "connect": "连接网卡",
    "disconnect": "断开网卡",
    "scan": "扫描从站",
    "read_states": "刷新从站状态",
    "request_state": "状态请求",
    "clear_error": "清除状态错误",
    "reconfig": "重配置从站",
    "recover": "恢复从站",
    "start_cycle": "启动周期通信",
    "stop_cycle": "停止周期通信",
    "set_output": "写入输出数据",
    "object_dictionary": "读取对象字典",
    "pdo_mapping": "读取 PDO 映射",
    "switch_mode": "切换模式",
}


# Describe missing XML sources explicitly while preserving other operation errors.
def _user_error_message(exc: BaseException, code: str, method: str, mutating: bool) -> str:
    if isinstance(exc, (RegisterWriteVerificationError, RustSessionError)):
        return str(exc)
    if isinstance(exc, EsiConfigSaveError):
        return str(exc)
    if isinstance(exc, RustStationAddressError):
        position = getattr(exc, "position", None)
        return (
            f"无法确认从站 {position} 的通信地址，请重新扫描。"
            if position is not None else str(exc)
        )
    if isinstance(exc, (BusInitializationRequired, StateRequestDisplayError, TopologyChangedError)):
        return str(exc)
    layout_error = _find_exception(exc, RustLayoutError)
    if layout_error is not None:
        return _rust_layout_message(layout_error)
    unsupported_error = _find_exception(exc, RustUnsupportedLayoutError)
    if unsupported_error is not None:
        return _rust_unsupported_layout_message(unsupported_error)
    output_length_error = _find_exception(exc, RustOutputLength)
    if output_length_error is not None:
        return str(output_length_error)
    if isinstance(exc, StateReadFailure):
        return "刷新从站状态未完成；请查看从站状态详情。"
    if code == "CANCELLED":
        return "操作已取消"
    if code == "EEPROM_BUSY":
        return "EEPROM 操作正在进行，请等待完成后再操作"
    if code == "SESSION_CHANGED":
        return "拓扑已更新，请重新操作"
    if code == "QUEUE_FULL":
        return "当前操作较多，请稍后再试"
    if code == "WORKER_STALLED":
        return "通信服务无响应，请重新启动软件后再连接设备"
    if method == "esi_load" and (
        isinstance(exc, FileNotFoundError) or isinstance(exc.__cause__, FileNotFoundError)
    ):
        return "无法找到该XML文件，请检查文件是否存在。"
    action = _OPERATION_LABELS.get(method)
    if action is None:
        if method.startswith("eeprom_"):
            action = "EEPROM 操作"
        elif method.startswith("register_"):
            action = "寄存器操作"
        elif method.startswith("sdo_"):
            action = "SDO 操作"
        elif method.startswith(("esi_", "sii_")):
            action = "设备描述操作"
        else:
            action = "当前操作"
    if _find_exception(exc, RustNotSent) is not None:
        return f"{action}未完成。请查看错误详情和当前操作条件。"
    if _find_exception(exc, (RustNotInCycle, RustAlError, RustNotConfigured)) is not None:
        return f"{action}未完成。请查看错误详情和当前操作条件。"
    if mutating and code == "COMMUNICATION":
        return f"无法确认{action}的结果。请先刷新设备状态，确认结果后再操作。"
    if code == "VALIDATION":
        return f"{action}未完成。请检查输入和当前操作条件。"
    return f"{action}未完成。请查看错误详情和当前操作条件。"


def _structured_error(
    exc: BaseException,
    *,
    request_id: int,
    method: str,
    spec: CommandSpec | None,
    session_id: int,
    snapshot: Any | None = None,
) -> dict[str, Any]:
    if isinstance(exc, RegisterWriteVerificationError):
        code = "REGISTER_WRITE_MISMATCH"
    elif isinstance(exc, StateRequestDisplayError):
        code = "STATE_REQUEST_FAILED"
    elif isinstance(exc, StateReadFailure):
        code = "STATE_READ_FAILED"
    elif exc.__class__.__name__ == "EepromOperationCancelled":
        code = "CANCELLED"
    elif isinstance(exc, EepromExclusiveError):
        code = "EEPROM_BUSY"
    elif isinstance(exc, StaleMasterSession):
        code = "SESSION_CHANGED"
    elif isinstance(exc, TimeoutError):
        code = "WORKER_STALLED"
    elif isinstance(exc, (ValueError, KeyError, PermissionError)):
        code = "VALIDATION"
    elif "queue is full" in str(exc):
        code = "QUEUE_FULL"
    else:
        code = "COMMUNICATION"
    mutating = bool(spec and spec.mutating)
    definite = _find_exception(exc, (
        TopologyChangedError, RustLayoutError, RustUnsupportedLayoutError, RustNotInCycle,
        RustOutputLength, RustAlError, RustNotSent, StateRequestDisplayError,
    )) is not None
    error = {
        "code": code,
        "message": str(exc),
        "user_message": _user_error_message(exc, code, method, mutating),
        "category": (
            "verification" if code == "REGISTER_WRITE_MISMATCH" else
            "configuration" if isinstance(exc, StateRequestDisplayError) and exc.details
            and exc.details.get("phase") in {"initialization", "pdo_mapping"} else
            "state" if code in {"STATE_REQUEST_FAILED", "STATE_READ_FAILED"} else
            "validation" if code == "VALIDATION" else "busy" if code == "EEPROM_BUSY" else "transport"
        ),
        "recoverable": code not in {"WORKER_STALLED"},
        "session_invalidated": code == "WORKER_STALLED",
        # A topology mismatch stops the operation before the requested change is made.
        "operation_result": "unknown" if mutating and code in {"WORKER_STALLED", "COMMUNICATION"}
        and not definite else "failed",
        "request_id": request_id,
        "method": method,
        "session_id": session_id,
    }
    if isinstance(exc, StateRequestDisplayError):
        error["details"] = exc.details
        error["operation_result"] = exc.operation_result
    if snapshot is not None:
        error["snapshot"] = snapshot
    return error


@dataclasses.dataclass(frozen=True, slots=True)
class _StoredRegisterPlan:
    plan: RegisterWritePlan
    session_id: int
    slave_signature: tuple[int, int, int, int, int | None]


class BridgeRuntime:
    """Long-lived JSON bridge. The Worker remains the sole EtherCAT Master owner."""

    def __init__(
        self,
        writer: JsonWriter,
        mode: BackendMode = BackendMode.REAL,
        *,
        audit_path: Path | None = None,
        library_index_path: Path | None = None,
        rediscovery_timeout_s: float = 3.0,
        rediscovery_poll_s: float = 0.1,
    ) -> None:
        self.writer = writer
        self.registry = load_command_registry()
        self.master_state = MasterStateMachine(mode)
        self._trace_directory = trace_directory()
        self._trace_operations = itertools.count(1) if self._trace_directory is not None else None
        # Per thread, so watch and idle tasks submitted meanwhile keep their own identity.
        self._frame_operation = threading.local()
        self.worker = self._new_worker(self.mode)
        self.cancel = threading.Event()
        self.documents: dict[str, Any] = {}
        self.targets: dict[str, tuple[bytes, Any, int, int | None, SlaveInfo | None]] = {}
        self.write_plans: dict[str, _StoredRegisterPlan] = {}
        self._asset_lock = threading.Lock()
        self._library_lock = threading.Lock()
        self._library_cache: dict[Path, tuple[tuple[int, int], list[dict[str, Any]], str | None]] = {}
        self._library_index = LibraryIndex(library_index_path, MAX_STORED_LIBRARY_SOURCES)
        self._last_progress: tuple[str, str, int | None, int, float] | None = None
        self.profiles = ProfileRegistry()
        self.audit = AuditLogger(audit_path)
        self.rediscovery_timeout_s = rediscovery_timeout_s
        self.rediscovery_poll_s = rediscovery_poll_s
        self._command_lock = threading.Lock()
        self._admission_lock = threading.Lock()
        self._register_jobs: dict[str, threading.Event] = {}
        self._register_capabilities: dict[tuple[int, int], tuple[int, int]] = {}
        self._eeprom_exclusive = False
        self._rust_session = False
        self._cycle_positions: set[int] = set()
        self._event_apply_lock = threading.RLock()
        self._next_process_data_at = 0.0
        self._worker_lock = threading.Lock()
        self._active_hardware_session: int | None = None
        self._worker_stalled = False
        self._stopped = threading.Event()
        self._events = threading.Thread(target=self._event_loop, name="Bridge events", daemon=True)
        self._events.start()
        self._idle_monitor = threading.Thread(target=self._idle_monitor_loop, name="Idle bus monitor", daemon=True)
        self._idle_monitor.start()

    def _new_worker(self, mode: BackendMode) -> EtherCatWorker:
        worker = EtherCatWorker(
            MockBackend if mode is BackendMode.DEMO else PysoemBackend,
            queue_limit=load_command_registry().hardware_queue,
            trace_dir=self._trace_directory if mode is BackendMode.REAL else None,
        )
        worker.start()
        return worker

    @property
    def mode(self) -> BackendMode:
        return self.master_state.mode

    @property
    def connected(self) -> bool:
        return self.master_state.snapshot().connected

    @property
    def cycle_running(self) -> bool:
        if self._rust_session:
            return bool(self._cycle_positions)
        return self.master_state.snapshot().cycle_running

    @property
    def slaves(self) -> list[Any]:
        return list(self.master_state.snapshot().slaves)

    @property
    def session_id(self) -> int:
        return self.master_state.session_id

    def snapshot(self) -> dict[str, Any]:
        snapshot = self.master_state.snapshot()
        return {
            "mode": snapshot.mode.value,
            "phase": snapshot.phase.value,
            "adapter": snapshot.adapter,
            "connected": snapshot.connected,
            "cycle_running": bool(self._cycle_positions) if self._rust_session else snapshot.cycle_running,
            "cycle_positions": sorted(self._cycle_positions) if self._rust_session else None,
            "slaves": list(snapshot.slaves),
            "session_id": snapshot.session_id,
            "revision": snapshot.revision,
            "last_error": snapshot.last_error,
            "worker_healthy": not self._worker_stalled,
            "worker_state": self.worker.state.value,
            "queue_depth": self.worker.queue_depth,
        }

    def _publish_snapshot(self) -> None:
        snapshot = self.snapshot()
        self.writer.event("bus_snapshot", snapshot, snapshot["session_id"])

    def _session_changed(self) -> None:
        self.write_plans.clear()
        self._cycle_positions.clear()
        with self._worker_lock:
            worker = self.worker
        worker.clear_backend_events()
        self._publish_snapshot()

    def _fault_worker(self, reason: str) -> None:
        with self._worker_lock:
            if self._worker_stalled:
                return
            self._worker_stalled = True
            self.worker.mark_stalled()
        self.master_state.faulted(reason)
        self._rust_session = False
        self._session_changed()
        self.writer.event(
            "worker_stalled", {"reason": reason, "session_id": self.session_id}, self.session_id
        )

    def _event_loop(self) -> None:
        while not self._stopped.wait(0.02):
            with self._worker_lock:
                worker = self.worker
            with self._event_apply_lock:
                events = worker.poll_events()
                if events:
                    self._apply_worker_events(events)

    def _drain_rust_events(self) -> None:
        if not self._rust_session:
            return
        with self._worker_lock:
            worker = self.worker
        with self._event_apply_lock:
            events = worker.poll_events()
            if events:
                self._apply_worker_events(events)

    @staticmethod
    def _event_positions(event: WorkerEvent) -> set[int]:
        payload = event.payload
        if isinstance(payload, dict):
            return {int(position) for position in payload.get("positions", [])}
        if isinstance(payload, (list, tuple)):
            positions: set[int] = set()
            for item in payload:
                if isinstance(item, int):
                    positions.add(item)
                elif isinstance(item, dict) and "position" in item:
                    positions.add(int(item["position"]))
                elif getattr(item, "position", None) is not None:
                    positions.add(int(item.position))
            return positions
        return set()

    def _apply_cycle_members(self, positions: set[int], session_id: int | None) -> None:
        self._cycle_positions = set(positions)
        running = self.master_state.snapshot().cycle_running
        if positions:
            if not running and self.slaves:
                self.master_state.cycle_started(self.slaves, expected_session=session_id)
        elif running:
            self.master_state.cycle_stopped(self.slaves, expected_session=session_id)

    def _apply_worker_events(self, events: list[WorkerEvent]) -> None:
        for event in events:
            try:
                if event.session_id is not None and event.session_id != self.session_id:
                    continue
                payload = event.payload
                if event.kind == "process_data":
                    # Keep bus exchange timing independent of display updates.
                    now = time.monotonic()
                    if now < self._next_process_data_at:
                        continue
                    self._next_process_data_at = now + PROCESS_DATA_UI_INTERVAL_S
                # Start/stop results are committed by the command lane. A delayed
                # event must not overwrite a subsequent requested slave state.
                if event.kind == "cycle_fault":
                    if self._rust_session:
                        positions = self._event_positions(event)
                        message = _rust_cycle_fault_message(payload)
                        if positions:
                            self.master_state.cycle_error(message, expected_session=event.session_id)
                            payload = {"message": message, "positions": sorted(positions)}
                        else:
                            self._cycle_positions.clear()
                            self.master_state.cycle_faulted(message, expected_session=event.session_id)
                            payload = message
                    else:
                        self.master_state.cycle_faulted(
                            str(event.payload), expected_session=event.session_id
                        )
                elif event.kind == "slaves_changed":
                    if self.master_state.states_updated(
                        event.payload or (), expected_session=event.session_id,
                        preserve_error=self._rust_session,
                    ):
                        self.write_plans.clear()
                elif self._rust_session and event.kind in {"cycle_started", "cycle_stopped", "cycle_members"}:
                    positions = set() if event.kind == "cycle_stopped" else self._event_positions(event)
                    self._apply_cycle_members(positions, event.session_id)
                elif event.kind == "worker_fatal":
                    with self._worker_lock:
                        self._worker_stalled = True
                    self.master_state.faulted(str(event.payload))
                    self.write_plans.clear()
                if event.kind in {
                    "cycle_started",
                    "cycle_stopped",
                    "cycle_members",
                    "cycle_fault",
                    "slaves_changed",
                    "worker_fatal",
                }:
                    self._publish_snapshot()
                # Worker initialization is distinct from complete bridge readiness.
                self.writer.event("worker_ready" if event.kind == "ready" else event.kind, payload, event.session_id)
            except StaleMasterSession:
                continue
            except BaseException:
                # A malformed event or a transient writer failure must not
                # terminate the only thread forwarding Worker state changes.
                continue

    def _record_state_read_failure(self, exc: BaseException, *, expected_session: int | None = None) -> None:
        if isinstance(exc, StateReadFailure):
            if self.master_state.states_updated(exc.slaves, expected_session=expected_session, preserve_error=True):
                self.write_plans.clear()
        else:
            self.master_state.state_read_failed(str(exc), expected_session=expected_session)

    def _idle_monitor_loop(self) -> None:
        while not self._stopped.wait(0.5):
            try:
                self._probe_idle_bus()
            except Exception:
                logger.exception("Idle bus monitor failed")

    def _probe_idle_bus(self) -> None:
        # Skip busy commands, including multi-frame EEPROM operations, rather than queue probes.
        if not self._command_lock.acquire(blocking=False):
            return
        try:
            before = self.master_state.snapshot()
            if (self._stopped.is_set() or self._worker_stalled or self._eeprom_exclusive
                    or self.worker.state is not WorkerState.READY or self.worker.queue_depth
                    or not before.connected or before.cycle_running or not before.slaves):
                return
            try:
                slaves = list(self._submit("probe_states", priority=Priority.WATCH))
            except Exception as exc:
                if self._stopped.is_set() or self._worker_stalled:
                    return
                self._record_state_read_failure(exc, expected_session=before.session_id)
                slaves = list(self.master_state.snapshot().slaves)
            if self._stopped.is_set() or tuple(slaves) == before.slaves:
                return
            self.master_state.states_updated(slaves, expected_session=before.session_id, preserve_error=True)
            self._publish_snapshot()
            previous_errors = {slave.position for slave in before.slaves if slave.state_error}
            current_errors = {slave.position for slave in slaves if slave.state_error}
            unavailable = sorted(current_errors - previous_errors)
            restored = sorted(previous_errors - current_errors)
            if unavailable or restored:
                self.writer.event("slave_state_observation_changed", {
                    "unavailable": unavailable, "restored": restored,
                }, before.session_id)
        finally:
            self._command_lock.release()

    def _remember_asset(self, cache: dict[str, Any], key: str, value: Any, limit: int) -> None:
        with self._asset_lock:
            cache[key] = value
            if len(cache) > limit:
                cache.pop(next(iter(cache)))

    def _get_asset(self, cache: dict[str, Any], key: str) -> Any:
        with self._asset_lock:
            value = cache.pop(key)
            cache[key] = value
            return value

    def _submit(
        self,
        operation: str | Any,
        *args: Any,
        priority: Priority = Priority.NORMAL,
        timeout: float = 15.0,
        fault_on_timeout: bool = True,
        write_position: int | None = None,
        bind_write: bool = False,
        **kwargs: Any,
    ) -> Any:
        if write_position is not None or bind_write:
            action = operation
            write_session = self._active_hardware_session
            if write_session is None:
                write_session = self.session_id

            def checked_write(backend: Any, *args: Any, **kwargs: Any) -> Any:
                if write_session != self.session_id:
                    raise StaleMasterSession("拓扑已更新，请重新操作")
                if write_position is not None and isinstance(backend, PysoemBackend):
                    backend.check_write_topology(write_position or None)
                if callable(action):
                    return action(backend, *args, **kwargs)
                return getattr(backend, action)(*args, **kwargs)

            operation = checked_write
        with self._worker_lock:
            if self._worker_stalled:
                raise RuntimeError(
                    "EtherCAT Worker 此前发生不可中断的通信超时；为避免请求继续堆积，请重新启动应用"
                )
            future = self.worker.submit(
                operation,
                *args,
                priority=priority,
                event_session_id=self.session_id,
                trace_operation=getattr(self._frame_operation, "value", None),
                **kwargs,
            )
        try:
            return future.result(timeout=timeout)
        except FutureTimeoutError as exc:
            # A queued task can be cancelled safely. If it is already running,
            # pySOEM may still be blocked in native code; fail subsequent requests
            # immediately instead of building a minutes-long queue behind it.
            if not future.cancel() and fault_on_timeout:
                self._fault_worker(f"EtherCAT Worker 操作超时（{timeout:g} 秒）")
            raise TimeoutError(f"EtherCAT Worker 操作超时（{timeout:g} 秒）") from exc

    def _auto_scan(self, preferred_adapter: str) -> dict[str, Any]:
        adapters = list(self._submit("enumerate_adapters"))
        ordered = _ordered_adapters(adapters, preferred_adapter)
        attempts: list[dict[str, Any]] = []
        for item in ordered:
            description = str(getattr(item, "description", "") or item.name)
            self.writer.event(
                "auto_scan_attempt",
                {"adapter": item.name, "description": description, "state": "started"},
                self.session_id,
            )
            started = time.perf_counter()
            try:
                def on_discovered(
                    slaves: list[Any], adapter_name: str = item.name
                ) -> None:
                    self.writer.event(
                        "scan_discovered",
                        {"adapter": adapter_name, "slaves": slaves},
                        self.session_id,
                    )

                def scan_adapter(backend: Any, name: str = item.name) -> tuple[dict[str, Any], list[Any], bool]:
                    attempt, slaves = _scan_adapter(backend, name, on_discovered)
                    return attempt, slaves, bool(getattr(backend, "rust_engine", False))

                attempt, slaves, rust_engine = self._submit(
                    scan_adapter,
                    timeout=AUTO_SCAN_ADAPTER_TIMEOUT_S,
                    fault_on_timeout=False,
                )
            except TimeoutError as exc:
                attempt = {
                    "adapter": item.name,
                    "slave_count": 0,
                    "elapsed_ms": round((time.perf_counter() - started) * 1000),
                    "timed_out": True,
                    "error": f"网卡 {description} 扫描超过 {AUTO_SCAN_ADAPTER_TIMEOUT_S:g} 秒",
                }
                attempts.append(attempt)
                self.writer.event(
                    "auto_scan_attempt",
                    {**attempt, "description": description, "state": "timed_out"},
                    self.session_id,
                )
                self._fault_worker(attempt["error"])
                raise TimeoutError(attempt["error"]) from exc

            attempts.append(attempt)
            self.writer.event(
                "auto_scan_attempt",
                {**attempt, "description": description, "state": "completed"},
                self.session_id,
            )
            if slaves:
                self._rust_session = rust_engine
                return {
                    "adapters": adapters,
                    "selected_adapter": item.name,
                    "connected": True,
                    "slaves": slaves,
                    "attempts": attempts,
                }

        selected = preferred_adapter if any(item.name == preferred_adapter for item in adapters) else ""
        if not selected and ordered:
            selected = ordered[0].name
        return {
            "adapters": adapters,
            "selected_adapter": selected,
            "connected": False,
            "slaves": [],
            "attempts": attempts,
        }

    # Coalesce telemetry without delaying device requests or hiding stage boundaries.
    def _progress(self, progress: OperationProgress) -> None:
        now = time.monotonic()
        key = (progress.operation, progress.stage, self._active_hardware_session)
        previous = self._last_progress
        if (
            previous is not None and previous[:3] == key
            and progress.completed > previous[3]
            and progress.completed < progress.total
            and now - previous[4] < EEPROM_PROGRESS_UI_INTERVAL_S
        ):
            return
        self._last_progress = (*key, progress.completed, now)
        self.writer.event("progress", progress, self._active_hardware_session)

    # Cache list metadata only; selecting a source still freezes freshly loaded bytes.
    def _library_source(self, source: Path, *, refresh: bool) -> tuple[list[dict[str, Any]], str | None]:
        stat = source.stat()
        stamp = (stat.st_mtime_ns, stat.st_size)
        cached = self._library_cache.get(source)
        if not refresh and cached is not None and cached[0] == stamp:
            return cached[1], cached[2]
        indexed = None if refresh else self._library_index.get(source, stamp)
        entries: list[dict[str, Any]] = []
        error = None
        try:
            if indexed is not None:
                entries = indexed
            elif source.suffix.lower() == ".bin":
                if not stat.st_size:
                    raise ValueError("烧录文件不能为空")
                validate_eeprom_range(0, stat.st_size + stat.st_size % 2)
                raw = source.read_bytes()
                entries.append({
                    "path": str(source), "sha256": hashlib.sha256(raw).hexdigest(),
                    "vendor_id": 0, "vendor_name": "", "ordinal": -1,
                    "device_name": "原始 BIN", "type_name": "原始 BIN",
                    "product_code": 0, "revision": 0, "byte_size": len(raw), "config_data": b"",
                })
            else:
                document = EsiParser().parse(source)
                entries = [{
                    "path": str(document.path), "sha256": document.sha256,
                    "vendor_id": document.vendor_id, "vendor_name": document.vendor_name,
                    "ordinal": device.ordinal, "device_name": device.name, "type_name": device.type_name,
                    "product_code": device.product_code, "revision": device.revision,
                    "byte_size": device.byte_size, "config_data": device.config_data,
                } for device in document.devices]
        except Exception as exc:
            error = str(exc)
        # A source edited during parsing must be reloaded on the next listing.
        after = source.stat()
        if stamp == (after.st_mtime_ns, after.st_size):
            self._library_cache.pop(source, None)
            self._library_cache[source] = (stamp, entries, error)
            if len(self._library_cache) > MAX_STORED_LIBRARY_SOURCES:
                self._library_cache.pop(next(iter(self._library_cache)))
            if error is None:
                self._library_index.remember(source, stamp, entries)
            else:
                self._library_index.forget(source)
        return entries, error

    def _audited(self, action: str, details: dict[str, Any], operation: Any) -> Any:
        try:
            result = operation()
        except BaseException as exc:
            self.audit.record(action, details, outcome="failed", error=str(exc))
            raise
        self.audit.record(action, details, outcome="succeeded")
        return result

    def _slave(self, position: int) -> Any:
        if not 1 <= position <= len(self.slaves):
            raise ValueError(f"Slave {position} is not available")
        return self.slaves[position - 1]

    def _slave_signature(self, position: int) -> tuple[int, int, int, int, int | None]:
        slave = self._slave(position)
        identity = slave.identity
        return (
            int(identity.vendor_id),
            int(identity.product_code),
            int(identity.revision),
            int(identity.serial_number),
            slave.configured_address,
        )

    def _register_definition(
        self, params: dict[str, Any], *, default_position: Any | None = None
    ) -> dict[str, Any] | None:
        """Resolve only against the selected slave's profile, never by address alone."""
        raw_position = params.get("position", default_position)
        if raw_position is None:
            return None
        position = int(raw_position)
        registry = self.profiles
        chip_model = self._register_profile(params, position, registry)
        definition_id = params.get("definition_id")
        if definition_id:
            counts = self._register_capabilities.get((self.session_id, position), (None, None))
            return registry.definition(chip_model, str(definition_id), *counts)
        # Compatibility for callers predating definition_id.  The UI always
        # sends it; this fallback is still profile- and esc-core-scoped.
        if "address" in params:
            return registry.find(chip_model, "esc_core", int(params["address"]))
        return None

    def _register_profile(
        self, params: dict[str, Any], position: int, registry: ProfileRegistry | None = None
    ) -> str:
        """Return the user-selected documentation profile, falling back to detected hardware."""
        registry = registry or self.profiles
        requested = params.get("profile")
        if requested is None:
            return self._slave(position).chip_model
        profile = registry.get(str(requested))
        if profile.chip_model != requested:
            raise ValueError(f"Unknown register profile: {requested}")
        return profile.chip_model

    @staticmethod
    def _require_master_read(definition: dict[str, Any]) -> None:
        if definition["address_space"] not in {"esc_core", "user_ram", "process_ram"} or not definition["master_access_allowed"] or not definition["direct_read_allowed"]:
            raise PermissionError(
                "This register is local to the PDI/HBI/PHY or otherwise unavailable through EtherCAT FPRD"
            )

    @staticmethod
    def _require_definition_range(params: dict[str, Any], definition: dict[str, Any]) -> None:
        if int(params["address"]) != int(definition["address"]):
            raise ValueError("Register address does not match the selected definition")
        requested_size = params.get("size")
        if requested_size is not None and int(requested_size) != int(definition["width"]):
            raise ValueError("Register width does not match the selected definition")

    def _read_register_snapshot(self, params: dict[str, Any]) -> dict[str, Any]:
        """Read bounded multi-datagram frames, yielding the Worker between frames."""
        position = int(params["position"])
        self._slave(position)
        profile = self._register_profile(params, position)
        cancel = params["_cancel"]
        started = time.perf_counter()
        values = []
        errors: dict[str, str] = {}
        skipped: dict[str, str] = {}
        frame_count = 0
        frame_error = None
        counts = self._register_capabilities.get((self.session_id, position))
        capability_values = []
        # A full snapshot discovers channel counts without changing AL state.
        if params.get("all") and not cancel.is_set():
            capability_values = self._submit("register_read_many", position, [(4, 1), (5, 1)], 2000, priority=Priority.WATCH)
            frame_count += 1
            if all(item.wkc == 1 and len(item.data) == 1 for item in capability_values):
                counts = tuple(min(32, item.data[0]) for item in capability_values)
                self._register_capabilities[(self.session_id, position)] = counts
            else:
                counts = (0, 0)
        definitions = self.profiles.catalog(profile, *(counts or (None, None)))
        by_id = {item["definition_id"]: item for item in definitions}
        if params.get("all"):
            targets = [item for item in definitions if item["address_space"] == "esc_core" and item["master_access_allowed"]]
        else:
            targets = []
            for request in params.get("requests", []):
                definition = by_id.get(str(request.get("definition_id", "")))
                if definition is None:
                    raise ValueError("Register definition is not in the selected slave profile")
                self._require_master_read(definition)
                self._require_definition_range(request, definition)
                targets.append(definition)
        targets = list({item["definition_id"]: item for item in targets}.values())
        ranges: dict[tuple[int, int], dict[str, Any]] = {}
        acquired = {(item.address, len(item.data)): item for item in capability_values}
        for definition in targets:
            key = definition["definition_id"]
            address, size = definition["address"], definition["width"]
            if definition["is_reserved"]:
                skipped[key] = "保留地址"
            elif (params.get("all") or params.get("automatic")) and not definition["automatic_read_allowed"]:
                skipped[key] = "需手动读取" if definition["requires_manual_read"] else "不适用"
            elif (address, size) in acquired:
                result = acquired[(address, size)]
                if result.wkc == 1:
                    values.append(result)
                else:
                    errors[key] = f"0x{address:04X} 读取失败，WKC={result.wkc}"
            else:
                ranges[(address, size)] = definition
        for frame in RegisterService.read_frames(ranges):
            if cancel.is_set():
                break
            frame_count += 1
            try:
                results = self._submit("register_read_many", position, frame, 2000, priority=Priority.WATCH)
            except CommunicationError as exc:
                # Preserve completed frames, expose the fault, and stop issuing reads.
                frame_error = str(exc)
                completed = {(item.address, len(item.data)) for item in values}
                for request, definition in ranges.items():
                    if request not in completed:
                        errors.setdefault(definition["definition_id"], f"0x{request[0]:04X} 读取已停止：{exc}")
                break
            for (address, size), result in zip(frame, results, strict=True):
                key = ranges[(address, size)]["definition_id"]
                if result.wkc == 1 and len(result.data) == size:
                    values.append(result)
                else:
                    errors[key] = f"0x{address:04X} 读取失败，WKC={result.wkc}，长度 {len(result.data)}/{size}"
        # Refresh values without retransmitting unchanged documentation and RAM windows.
        catalog_version = self.profiles.catalog_version(profile, *(counts or (None, None)))
        catalog_changed = params.get("all") and params.get("catalog_version") != catalog_version
        return {
            "values": values, "errors": errors, "skipped": skipped,
            "cancelled": cancel.is_set(), "frame_count": frame_count,
            "duration_ms": (time.perf_counter() - started) * 1000, "timestamp": time.time(),
            # Documentation includes local-only registers and manually read memory windows.
            "catalog": self.profiles.catalog_summary(profile, *(counts or (None, None))) if catalog_changed else None,
            "catalog_version": catalog_version,
            "error": frame_error,
        }

    def dispatch(
        self, method: str, params: dict[str, Any], *, deadline_at_ms: int | None = None,
        session_id: int | None = None,
    ) -> Any:
        spec = self.registry.require(method)
        if deadline_at_ms is not None and time.time_ns() // 1_000_000 >= deadline_at_ms:
            raise TimeoutError("request expired before execution")
        if method == "cancel":
            self.cancel.set()
            return {"cancelled": True}
        if method == "register_cancel":
            # Cancellation has a control lane and never waits for the hardware lock.
            request_id = str(params.get("request_id", ""))
            if not request_id or len(request_id) > 128:
                raise ValueError("Invalid register request identifier")
            with self._admission_lock:
                if len(self._register_jobs) < 128 or request_id in self._register_jobs:
                    self._register_jobs.setdefault(request_id, threading.Event()).set()
            return {"cancelled": True}
        if method == "status":
            return self.snapshot()
        if spec.lane == "metadata":
            # Local metadata must remain available even while native hardware is
            # blocked. It never receives a backend/Master reference.
            return self._dispatch_serial(method, params)
        if method == "shutdown":
            with self._admission_lock:
                for job in self._register_jobs.values():
                    job.set()
            self.shutdown()
            return {"stopped": True}
        self._check_rust_session(method)
        admitted_session = self.session_id
        if session_id is not None and session_id != admitted_session:
            raise StaleMasterSession("拓扑已更新，请重新操作")
        exclusive_owner = method in {"eeprom_flash", "eeprom_restore"}
        with self._admission_lock:
            if method in {"disconnect", "scan", "auto_scan", "switch_mode"}:
                for job in self._register_jobs.values():
                    job.set()
            if self._eeprom_exclusive:
                raise EepromExclusiveError("EEPROM 正在烧录或恢复，其他硬件命令已被拒绝")
            if method in {"register_snapshot", "register_watch"}:
                request_id = str(params.get("request_id", ""))
                if not request_id or len(request_id) > 128:
                    raise ValueError("Invalid register request identifier")
                params = {**params, "_cancel": self._register_jobs.setdefault(request_id, threading.Event())}
            if exclusive_owner:
                # Reserve exclusivity before waiting for the serial command lock so
                # requests admitted afterwards never sit behind a long EEPROM write.
                self._eeprom_exclusive = True
        try:
            with self._command_lock:
                self._check_rust_session(method)
                if not exclusive_owner:
                    # Close the race where this request passed admission immediately
                    # before an EEPROM request reserved exclusivity.
                    with self._admission_lock:
                        if self._eeprom_exclusive:
                            raise EepromExclusiveError("EEPROM 正在烧录或恢复，其他硬件命令已被拒绝")
                if deadline_at_ms is not None and time.time_ns() // 1_000_000 >= deadline_at_ms:
                    raise TimeoutError("request expired while waiting in the hardware queue")
                self._active_hardware_session = admitted_session if spec.mutating else self.session_id
                if self._trace_operations is not None and self.mode is BackendMode.REAL:
                    self._frame_operation.value = (f"user:{next(self._trace_operations)}", method)
                try:
                    return self._dispatch_serial(method, params)
                finally:
                    self._active_hardware_session = None
                    self._frame_operation.value = None
        finally:
            if method in {"register_snapshot", "register_watch"}:
                with self._admission_lock:
                    self._register_jobs.pop(str(params["request_id"]), None)
            if exclusive_owner:
                with self._admission_lock:
                    self._eeprom_exclusive = False

    def _check_rust_session(self, method: str) -> None:
        if self._rust_session and method not in RUST_HARDWARE_COMMANDS:
            raise RustSessionError(RUST_SESSION_MESSAGE)

    def _require_rust_station_out_of_cycle(self, position: int, message: str = RUST_STOP_FOR_SAFE_OP) -> None:
        if self._rust_session and position in self._cycle_positions:
            raise RuntimeError(message)

    def _stop_rust_cycle(self) -> list[SlaveInfo]:
        positions = sorted(self._cycle_positions)
        if not positions:
            self._drain_rust_events()
            return self.slaves
        first_error: BaseException | None = None
        stopped: set[int] = set()
        for target_position in positions:
            try:
                slaves = list(self._submit(
                    "request_state", target_position, EtherCatState.SAFE_OP,
                    MANUAL_STATE_REQUEST_TIMEOUT_US, timeout=60, process_data=False,
                    cycle_period_ms=10, write_position=target_position,
                ))
            except StaleMasterSession:
                raise
            except BaseException as exc:
                if first_error is None:
                    first_error = exc
                continue
            stopped.add(target_position)
            self.master_state.states_updated(slaves)
            self._drain_rust_events()
        self._cycle_positions.difference_update(stopped)
        self._drain_rust_events()
        if first_error is not None:
            raise first_error
        if not self._cycle_positions and self.master_state.snapshot().cycle_running:
            self.master_state.cycle_stopped(self.slaves)
        return self.slaves

    def _start_pdo_cycle(
        self, period_ms: float, position: int | None, *, write_position: int | None = None,
    ) -> list[SlaveInfo]:
        self._submit(lambda _backend: None, bind_write=True, write_position=write_position, priority=Priority.CONTROL)
        _, _, _, slaves, _ = self._submit(
            "__start_cycle__", period_ms, 2000, 5, position=position, priority=Priority.CONTROL, timeout=60,
        )
        self.master_state.cycle_started(slaves)
        return slaves

    def _dispatch_serial(self, method: str, params: dict[str, Any]) -> Any:
        if method == "switch_mode":
            mode = BackendMode(params["mode"])
            if self.connected or self.cycle_running:
                raise RuntimeError("切换模式前必须停止周期通信并断开网卡")
            with self._worker_lock:
                old_worker = self.worker
                if not old_worker.shutdown():
                    raise RuntimeError("旧 EtherCAT Worker 无法安全退出；拒绝创建第二个 Master，请重启应用")
                self.worker = self._new_worker(mode)
                self._worker_stalled = False
            self.master_state.switch_mode(mode)
            self._session_changed()
            return {"mode": mode.value}
        if method == "enumerate_adapters":
            return self._submit("enumerate_adapters")
        if method == "auto_scan":
            if self.connected or self.cycle_running:
                raise RuntimeError("自动扫描前必须先断开当前网卡")
            preferred = str(params.get("preferred_adapter") or "")
            try:
                result = self._auto_scan(preferred)
            except BaseException as exc:
                if not self._worker_stalled:
                    self.master_state.connect_failed(str(exc))
                    self._session_changed()
                raise
            selected = str(result["selected_adapter"]) if result["connected"] else None
            self.master_state.auto_scan_completed(selected, result["slaves"])
            self._session_changed()
            return result
        if method == "connect":
            if self.connected:
                raise RuntimeError("Master 已连接；请先断开当前网卡")
            adapter = str(params["adapter"])
            try:
                self._rust_session = self._submit(_connect_adapter, adapter)
            except BaseException as exc:
                if not self._worker_stalled:
                    self.master_state.connect_failed(str(exc))
                    self._session_changed()
                raise
            self.master_state.connect_succeeded(adapter)
            self._session_changed()
            return {"connected": True}
        if method == "disconnect":
            failure: BaseException | None = None
            if self._rust_session:
                if self._cycle_positions:
                    try:
                        self._stop_rust_cycle()
                    except BaseException as exc:
                        self._fault_worker(f"断开前无法安全停止周期通信：{exc}")
                        raise
            elif self.cycle_running:
                try:
                    self._submit("__stop_cycle__", priority=Priority.CONTROL, timeout=20)
                except BaseException as exc:
                    self._fault_worker(f"断开前无法安全停止周期通信：{exc}")
                    raise
            try:
                self._submit("disconnect")
            except BaseException as exc:
                failure = exc
            finally:
                self._rust_session = False
                if not self._worker_stalled:
                    self.master_state.disconnect_completed(str(failure) if failure is not None else None)
                    self._session_changed()
            if failure is not None:
                raise failure
            return {"connected": False}
        if method == "scan":
            if self._rust_session:
                if self._cycle_positions or self.cycle_running:
                    raise RuntimeError("请先将处于 OP 的从站切换到 SAFE-OP，再重新扫描。")
            elif self.cycle_running:
                raise RuntimeError("周期通信运行时不能重新扫描，请先停止周期通信")
            if not self.connected:
                raise RuntimeError("Master 未连接，无法扫描从站")
            try:
                adapter = self.master_state.snapshot().adapter

                def on_discovered(discovered: list[Any]) -> None:
                    self.writer.event(
                        "scan_discovered",
                        {"adapter": adapter, "slaves": discovered},
                        self.session_id,
                    )

                slaves = list(
                    self._submit(lambda backend: backend.scan(on_discovered), timeout=30)
                )
            except BaseException as exc:
                if not self._worker_stalled:
                    self.master_state.scan_failed(str(exc))
                    self._session_changed()
                raise
            self.master_state.scan_succeeded(slaves)
            try:
                refreshed = list(self._submit("read_states"))
            except BaseException as exc:
                # Discovery remains valid even when a follow-up state read has
                # a transient transport failure. Keep the scanned topology and
                # surface the read failure in the same published snapshot.
                self._record_state_read_failure(exc)
            else:
                if self.master_state.states_updated(refreshed):
                    self.write_plans.clear()
                slaves = refreshed
            self._session_changed()
            return slaves
        if method == "read_states":
            try:
                slaves = list(self._submit("read_states", **({"refresh_eeprom": True} if params.get("refresh_eeprom") else {})))
            except BaseException as exc:
                self._record_state_read_failure(exc)
                self._publish_snapshot()
                raise
            if self.master_state.states_updated(slaves):
                self.write_plans.clear()
            self._publish_snapshot()
            return slaves
        if method == "clear_error":
            if not self._rust_session and self.cycle_running:
                raise RuntimeError("周期通信运行时不能清除从站状态错误，请先请求 SAFE-OP")
            position = int(params["position"])
            try:
                slaves = list(self._submit(
                    "clear_error", position, DEFAULT_STATE_TRANSITION_TIMEOUT_US, timeout=60, write_position=position,
                ))
            except (StaleMasterSession, TopologyChangedError):
                raise
            except BaseException:
                if not self._worker_stalled:
                    try:
                        self._dispatch_serial("read_states", {})
                    except BaseException as refresh_error:
                        self._record_state_read_failure(refresh_error)
                        self._publish_snapshot()
                raise
            if self.master_state.states_updated(slaves):
                self.write_plans.clear()
            self._publish_snapshot()
            return slaves
        if method == "request_state":
            raw_position = params.get("position")
            position = None if raw_position in {None, 0} else int(raw_position)
            state = EtherCatState(int(params["state"]))
            if self._rust_session and state not in (
                EtherCatState.INIT, EtherCatState.PRE_OP, EtherCatState.SAFE_OP, EtherCatState.OP,
            ):
                raise RustSessionError(RUST_SESSION_MESSAGE)
            rust_cycle_period_ms = 10
            if self._rust_session:
                rust_cycle_period_ms = int(params.get("cycle_period_ms", 10))
                if rust_cycle_period_ms not in {4, 10, 20, 50}:
                    raise ValueError("cycle_period_ms must be one of 4, 10, 20, or 50")
                if position is None and self.slaves:
                    self._submit(lambda _backend: None, write_position=0)
                    failures: list[StateRequestDisplayError] = []
                    for slave in self.slaves:
                        try:
                            self._dispatch_serial(method, {**params, "position": slave.position})
                        except StateRequestDisplayError as exc:
                            failures.append(exc)
                        except RustNotSent as exc:
                            failures.append(StateRequestDisplayError(
                                f"从站 {slave.position}：{exc}",
                                {"positions": [slave.position], "cause": str(exc)},
                            ))
                    if len(failures) == 1:
                        raise failures[0]
                    if failures:
                        details = [failure.details or {} for failure in failures]
                        raise StateRequestDisplayError(
                            "；".join(map(str, failures)),
                            {
                                "target": int(state),
                                "positions": [position for item in details for position in item.get("positions", [])],
                                "initial_states": {key: value for item in details
                                                   for key, value in item.get("initial_states", {}).items()},
                                "observations": [row for item in details for row in item.get("observations", [])],
                                "failures": details,
                            },
                            "unknown" if any(failure.operation_result == "unknown" for failure in failures) else "failed",
                        )
                    return list(self.slaves)
            write_position: int | None = position or 0
            if not self._rust_session and self.cycle_running and state is not EtherCatState.OP:
                self._submit(lambda backend: None, write_position=write_position)
                write_position = None
                self._dispatch_serial("stop_cycle", {})
            starting_states = {slave.position: slave.state for slave in self.slaves
                               if not slave.state_error and slave.state is not EtherCatState.NONE}
            current: list[SlaveInfo] | None = None
            try:
                if self._rust_session:
                    slaves = list(self._submit(
                        "request_state", position, state, MANUAL_STATE_REQUEST_TIMEOUT_US,
                        timeout=60, process_data=False, cycle_period_ms=rust_cycle_period_ms,
                        write_position=write_position,
                    ))
                elif state is EtherCatState.OP and self.cycle_running:
                    self._submit(lambda _backend: None, write_position=write_position, priority=Priority.CONTROL)
                    slaves = self._submit("__request_op__", position, priority=Priority.CONTROL, timeout=60)
                elif state is EtherCatState.OP:
                    slaves = self._start_pdo_cycle(float(params.get("cycle_period_ms", 10)), position,
                                                   write_position=write_position)
                else:
                    slaves = list(self._submit(
                        "request_state", position, state, MANUAL_STATE_REQUEST_TIMEOUT_US,
                        timeout=60, process_data=False, write_position=write_position,
                    ))
            except (BusInitializationRequired, StaleMasterSession, TopologyChangedError, RustNotSent):
                raise
            except BaseException as exc:
                if self._worker_stalled:
                    # Keep the communication-service failure and its restart guidance.
                    raise
                not_sent = _find_exception(exc, RustNotSent)
                if not_sent is not None:
                    if not_sent is not exc:
                        raise not_sent from exc
                    raise
                try:
                    current = list(self._submit("read_states"))
                except BaseException as refresh_error:
                    self._record_state_read_failure(refresh_error)
                    current = list(self.slaves)
                else:
                    if self.master_state.states_updated(current):
                        self.write_plans.clear()
                self._publish_snapshot()
                failure = exc if isinstance(exc, StateRequestFailure) else None
                targets = [slave for slave in (current if current is not None else self.slaves)
                           if (slave.position == failure.position if failure is not None and failure.position is not None
                               else position is None or slave.position == position)]
                op_observations = failure.observed if failure is not None and failure.target is EtherCatState.OP else {}
                if op_observations:
                    targets = [slave for slave in targets if slave.position not in op_observations
                               or not al_state_reached(op_observations[slave.position][0], state)] or targets
                phase = failure.phase if failure is not None else "transition"
                details = {
                    "phase": phase, "target": int(state),
                    "positions": [slave.position for slave in targets],
                    "initial_states": {str(key): int(value) for key, value in
                                       (failure.initial_states if failure is not None else starting_states).items()},
                    "observations": [{"position": key, "raw_state": raw, "al_status": code}
                                     for key, (raw, code) in (failure.observed.items() if failure is not None else ())],
                    "cause": str(exc),
                }
                failure_position = (
                    failure.position if failure is not None and failure.position is not None else position
                )
                rust_layout = _find_exception(exc, RustLayoutError)
                if rust_layout is not None:
                    layout_position = failure_position if failure_position is not None else getattr(rust_layout, "position", None)
                    raise StateRequestDisplayError(
                        _rust_layout_message(rust_layout, layout_position), details, "failed",
                    ) from exc
                rust_unsupported = _find_exception(exc, RustUnsupportedLayoutError)
                if rust_unsupported is not None:
                    unsupported_position = failure_position if failure_position is not None else getattr(rust_unsupported, "position", None)
                    raise StateRequestDisplayError(
                        _rust_unsupported_layout_message(rust_unsupported, unsupported_position), details, "failed",
                    ) from exc
                cause = failure.__cause__ if failure is not None and failure.__cause__ is not None else (
                    failure.cause if failure is not None and failure.cause is not None else exc
                )
                timed_out = (
                    isinstance(exc, StateTransitionTimeoutError) or failure is not None and failure.timed_out
                    or isinstance(cause, RustTransitionTimeout)
                )
                write_unconfirmed = (
                    isinstance(exc, AlControlWriteError) or failure is not None and failure.write_failed
                    or isinstance(cause, RustUnconfirmed)
                )

                def describe(slave: SlaveInfo) -> str:
                    prefix = f"从站 {slave.position}：{state.label} 请求未完成"
                    # Failed reads retain cached AL values; only report the latest observation.
                    raw_state = slave.raw_state
                    al_code = slave.observed_al_status if slave.state_error else slave.al_status
                    current_label = "未知状态" if slave.state_error else slave.state.label
                    state_separator = "" if slave.state_error else " "
                    if slave.state_error and slave.raw_state is not None:
                        current_label += f"(0x{slave.raw_state & 0x0F:02X})"
                    if slave.position in op_observations:
                        raw_state, al_code = op_observations[slave.position]
                        if (raw_state & 0x0F) in (1, 2, 3, 4, 8):
                            current_label = EtherCatState(raw_state & 0x0F).label
                            state_separator = " "
                    if al_code and not (raw_state or 0) & 0x40:
                        name = al_status_info(al_code).name
                        if name == "未知AL状态码":
                            name = "未知状态码"
                        return f"{prefix}；当前为{state_separator}{current_label}；AL 错误码 0x{al_code:04X}（{name}）"
                    if timed_out:
                        transition = f"从站 {slave.position}：{current_label} → {state.label} 超时"
                        # Only a transition timeout means the slave did not answer the AL request.
                        return f"{transition}，从站未响应" if phase == "transition" else transition
                    if write_unconfirmed:
                        return f"{prefix}；无法确认请求结果"
                    if slave.state_error and slave.raw_state is None:
                        return f"{prefix}；无法读取从站状态"
                    return f"{prefix}；当前为{state_separator}{current_label}"

                message = "；".join(describe(slave) for slave in targets) or f"{state.label} 请求未完成；无法读取从站状态"
                unconfirmed = (phase == "refresh" or phase not in {"initialization", "pdo_mapping", "acknowledgement"}
                               and (current is None or any(slave.state_error for slave in targets)
                                    or isinstance(exc, AlControlWriteError)
                                    or failure is not None and (failure.write_failed or failure.read_failed)
                                    or isinstance(cause, RustUnconfirmed)))
                raise StateRequestDisplayError(message, details, "unknown" if unconfirmed else "failed") from exc
            self.master_state.states_updated(slaves)
            self._drain_rust_events()
            self._publish_snapshot()
            return slaves
        if method in {"reconfig", "recover"}:
            position = int(params["position"])
            if self._rust_session:
                if position in self._cycle_positions:
                    message = (
                        "请先将该从站切换到 SAFE-OP，再执行故障恢复。"
                        if method == "recover" else "请先将该从站切换到 SAFE-OP，再切换 ESC 型号。"
                    )
                    raise RuntimeError(message)
            elif self.cycle_running:
                raise RuntimeError("周期通信运行时不能重配置或恢复从站，请先停止周期通信")
            try:
                operation = "reconfig_with_result" if method == "reconfig" and self.mode is BackendMode.REAL else method
                result = self._submit(operation, position, 2_000_000, write_position=position)
                succeeded = result.succeeded if isinstance(result, ReconfigResult) else bool(result)
                if not succeeded:
                    raise RuntimeError(f"从站 {position} {method} 未成功")
                slaves = list(self._submit("read_states"))
                recovered = next((item for item in slaves if item.position == position), None)
                if recovered is None:
                    raise RuntimeError(f"从站 {position} {method} 返回成功，但状态复核时未发现该从站")
                raw = int(recovered.state) if recovered.raw_state is None else recovered.raw_state
                expected = recovered.state
                if method == "reconfig":
                    expected = result.target if isinstance(result, ReconfigResult) else EtherCatState.SAFE_OP
                unexplained_code = method == "recover" and recovered.al_status and not raw & 0x40
                if (expected is EtherCatState.NONE or recovered.state_error
                        or not al_state_reached(raw, expected) or unexplained_code):
                    raise RuntimeError(
                        f"从站 {position} {method} 返回成功，但状态复核未通过："
                        f"{recovered.state.name}，AL 状态码 0x{int(recovered.al_status):04X}"
                    )
            except (BusInitializationRequired, StaleMasterSession, TopologyChangedError):
                raise
            except BaseException as exc:
                if self._rust_session:
                    self.master_state.cycle_error(str(exc))
                    self._drain_rust_events()
                    self._publish_snapshot()
                elif not self._worker_stalled:
                    self.master_state.topology_changed((), str(exc))
                    self._session_changed()
                if method == "reconfig" and isinstance(exc, StateTransitionTimeoutError):
                    raise StateRequestDisplayError(f"从站 {position}：重新配置超时，从站未响应") from exc
                raise
            if self._rust_session:
                self.master_state.states_updated(slaves)
                self.write_plans.clear()
                self._drain_rust_events()
                self._publish_snapshot()
            else:
                self.master_state.topology_changed(slaves)
                self._session_changed()
            response = {"succeeded": True, "slaves": slaves}
            if isinstance(result, ReconfigResult) and result.notice is not None:
                response["notice"] = result.notice
            return response
        if method == "sdo_read":
            data = self._submit(
                "sdo_read",
                int(params["position"]),
                int(params["index"]),
                int(params["subindex"]),
            )
            return {"data": data}
        if method == "sdo_write":
            data = bytes.fromhex(str(params["data"]))
            position = int(params["position"])
            index = int(params["index"])
            subindex = int(params["subindex"])
            self._submit("sdo_write", position, index, subindex, data, bind_write=True)
            readback = self._submit("sdo_read", position, index, subindex)
            return {"data": data, "readback": readback, "verified": readback == data}
        if method == "object_dictionary":
            return self._submit("read_object_dictionary", int(params["position"]))
        if method == "pdo_mapping":
            position = int(params["position"])
            rx = self._submit("read_pdo_mapping", position, PdoDirection.RX)
            tx = self._submit("read_pdo_mapping", position, PdoDirection.TX)
            return {"rx": rx, "tx": tx}
        if method == "set_output":
            data = bytes.fromhex(str(params["data"]))
            self._submit("set_output", int(params["position"]), data, bind_write=True)
            return {"applied": True, "data": data}
        if method == "start_cycle":
            if self.cycle_running:
                raise RuntimeError("周期通信已经运行")
            try:
                self._start_pdo_cycle(float(params["period_ms"]), params.get("position") or None)
            except (BusInitializationRequired, StaleMasterSession, TopologyChangedError):
                raise
            except BaseException as exc:
                if self._worker_stalled:
                    raise
                try:
                    slaves = list(self._submit("read_states"))
                except BaseException as refresh_error:
                    self._record_state_read_failure(refresh_error)
                else:
                    self.master_state.cycle_faulted(str(exc), slaves)
                self._publish_snapshot()
                raise
            self._publish_snapshot()
            return {"running": True}
        if method == "stop_cycle":
            if self._rust_session:
                try:
                    self._stop_rust_cycle()
                except BaseException as exc:
                    self._fault_worker(f"周期通信无法安全停止：{exc}")
                    raise
                self._publish_snapshot()
                return {"running": False, "slaves": self.slaves}
            try:
                result = self._submit("__stop_cycle__", priority=Priority.CONTROL, timeout=20)
            except BaseException as exc:
                self._fault_worker(f"周期通信无法安全停止：{exc}")
                raise
            self.master_state.cycle_stopped(result or self.slaves)
            self._publish_snapshot()
            return {"running": False, "slaves": self.slaves}
        if method == "register_catalog":
            position = params.get("position")
            registry = self.profiles
            chip_model = self._register_profile(params, int(position), registry) if position is not None else "Generic ESC"
            counts = self._register_capabilities.get((self.session_id, int(position)), (None, None)) if position is not None else (None, None)
            # Version-aware page requests reuse their session catalog on return visits.
            if "catalog_version" in params:
                version = registry.catalog_version(chip_model, *counts)
                return {"catalog": registry.catalog_summary(chip_model, *counts) if params["catalog_version"] != version else None,
                        "catalog_version": version}
            return registry.catalog_summary(chip_model, *counts)
        if method == "register_definition":
            definition = self._register_definition(params)
            if definition is None:
                raise ValueError("Register definition requires position and definition_id")
            return {**definition, "manuals": manual_references(definition)}
        if method == "register_raw_read":
            # Raw access retains the actual read counter without catalog policy.
            return self._submit(lambda backend: RegisterService(backend).read_raw(
                int(params["position"]), int(params["address"]), int(params["size"]),
            ))
        if method == "register_read":
            definition = self._register_definition(params)
            if definition is not None:
                self._require_master_read(definition)
                self._require_definition_range(params, definition)
            result = self._submit(
                lambda backend: RegisterService(backend).read(
                    int(params["position"]),
                    int(params["address"]),
                    int(params["size"]),
                    address_space=str(definition["address_space"]) if definition is not None else "esc_core",
                    master_access_allowed=bool(definition["master_access_allowed"])
                    if definition is not None
                    else True,
                )
            )
            return result
        if method == "register_raw_write":
            # Serialize the raw write and its single readback as one worker task.
            position, address, size = int(params["position"]), int(params["address"]), int(params["size"])
            data = bytes.fromhex(str(params["data"]))
            if len(data) != size:
                raise ValueError(f"Raw register write must be exactly {size} bytes")
            details = {"position": position, "address": f"0x{address:04X}", "target": data.hex(" ").upper(), "raw": True}
            try:
                result = self._submit(
                    lambda backend: RegisterService(backend).write_raw(position, address, data), write_position=position,
                )
            except BaseException as exc:
                self.audit.record("register_write", details, outcome="failed", error=str(exc))
                raise
            details["write_wkc"] = result.write_wkc
            details["read_wkc"] = result.readback.wkc if result.readback else None
            if result.read_error:
                details["read_error"] = result.read_error
            if result.write_error or result.write_wkc != 1:
                self.audit.record("register_write", details, outcome="failed", error=result.write_error or f"WKC={result.write_wkc}")
            else:
                self.audit.record("register_write", details, outcome="succeeded")
            return result
        if method in {"register_snapshot", "register_watch"}:
            return self._read_register_snapshot(params)
        if method == "register_prepare_write":
            known_register = bool(params.get("known_register", False))
            data = bytes.fromhex(str(params["data"]))
            expected_width = None
            expected_semantics = None
            definition_id = None
            address_space = "esc_core"
            master_access_allowed = True
            direct_write_allowed = True
            if known_register:
                definition = self._register_definition(params)
                if definition is None:
                    raise ValueError("Known register must include a definition_id from the selected slave profile")
                self._require_definition_range(params, definition)
                if definition["address_space"] not in {"esc_core", "user_ram", "process_ram"} or not definition["master_access_allowed"]:
                    raise PermissionError("This register is local to the PDI/HBI/PHY or otherwise unavailable through EtherCAT")
                expected_width = int(definition["width"])
                if len(data) != expected_width:
                    raise ValueError(f"Known register write must be exactly {expected_width} bytes")
                expected_semantics = AccessSemantics(str(definition["access"]))
                definition_id = str(definition["definition_id"])
                address_space = str(definition["address_space"])
                master_access_allowed = bool(definition["master_access_allowed"])
                direct_write_allowed = bool(definition["direct_write_allowed"])
            else:
                expected_width = int(params["size"])
                if not 1 <= expected_width <= 256:
                    raise ValueError("Raw register width must be between 1 and 256 bytes")
                if len(data) != expected_width:
                    raise ValueError(f"Raw register write must be exactly {expected_width} bytes")
            semantics = AccessSemantics(str(params["semantics"]))
            plan = self._submit(
                lambda backend: RegisterService(backend).prepare_write(
                    int(params["position"]),
                    int(params["address"]),
                    data,
                    semantics,
                    known_register,
                    expected_width=expected_width,
                    expected_semantics=expected_semantics,
                    definition_id=definition_id,
                    address_space=address_space,
                    master_access_allowed=master_access_allowed,
                    direct_write_allowed=direct_write_allowed,
                )
            )
            plan_id = uuid.uuid4().hex
            if len(self.write_plans) >= MAX_STORED_WRITE_PLANS:
                self.write_plans.pop(next(iter(self.write_plans)))
            self.write_plans[plan_id] = _StoredRegisterPlan(
                plan,
                self.session_id,
                self._slave_signature(plan.position),
            )
            return {"plan_id": plan_id, "plan": plan}
        if method == "register_execute_write":
            stored = self.write_plans.pop(str(params["plan_id"]), None)
            if stored is None:
                raise RuntimeError("写入失败：本次操作无法继续，请重新操作。")
            if stored.session_id != self.session_id:
                raise RuntimeError("写入失败：目标从站连接已变化，请重新操作。")
            if stored.slave_signature != self._slave_signature(stored.plan.position):
                raise RuntimeError("写入失败：目标从站已变化，请重新操作。")
            plan = stored.plan
            details = {
                "position": plan.position,
                "address": f"0x{plan.address:04X}",
                "semantics": plan.semantics.value,
                "current": plan.current.hex(" ").upper(),
                "target": plan.target.hex(" ").upper(),
                "changed_mask": plan.changed_mask.hex(" ").upper(),
                "known_register": plan.known_register,
                "definition_id": plan.definition_id,
            }
            try:
                result = self._submit(
                    lambda backend: RegisterService(backend).execute_write(plan), write_position=plan.position,
                )
            except BaseException as exc:
                self.audit.record("register_write", details, outcome="failed", error=str(exc))
                raise
            if result.verified is False:
                self.audit.record("register_write", details, outcome="failed", error=result.conclusion)
                raise RegisterWriteVerificationError(result.conclusion)
            self.audit.record("register_write", details, outcome="succeeded")
            return result
        if method == "register_reset":
            position = int(params["position"])
            registry = self.profiles
            profile_name = self._register_profile(params, position, registry)
            profile = registry.get(profile_name)
            if not profile.reset_supported:
                raise RuntimeError(f"{profile_name} 未声明支持 ESC RES 复位序列")
            self._require_rust_station_out_of_cycle(position)
            try:
                result = self._audited(
                    "register_reset_ecat",
                    {"position": position, "address": "0x0040", "sequence": "52 45 53"},
                    lambda: self._submit(
                        lambda backend: ResetService(backend).reset_ecat(position), write_position=position,
                    ),
                )
            finally:
                if self._rust_session:
                    try:
                        slaves = list(self._submit("read_states"))
                    except BaseException:
                        pass
                    else:
                        self.master_state.states_updated(slaves)
                    self.write_plans.clear()
                    self._drain_rust_events()
                    self._publish_snapshot()
                else:
                    self.master_state.topology_changed((), "ESC 已复位，需要重新扫描总线")
                    self._session_changed()
            return result
        if method == "eeprom_read":
            position = int(params["position"])
            if self._rust_session:
                self._require_rust_station_out_of_cycle(position)
            elif self.cycle_running:
                raise RuntimeError("完整读取 EEPROM 前必须先安全停止周期通信")
            self.cancel.clear()
            raw = self._submit(
                lambda backend: EepromService(backend).read_full(
                    int(params["position"]), progress=self._progress, cancel=self.cancel.is_set,
                    capacity=int(params["capacity"]) if params.get("capacity") is not None else None,
                ),
                timeout=300,
            )
            response: dict[str, Any] = {
                "data": raw,
                "size": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest(),
                "read_at": datetime.now(UTC).isoformat(),
            }
            response.update(image_layout(raw))
            try:
                parsed = SiiParser().parse(raw)
            except Exception as exc:
                response.update({"sii_valid": False, "sii_error": str(exc)})
            else:
                response.update(
                    {
                        "sii_valid": True,
                        "identity": {
                            "vendor_id": parsed.vendor_id,
                            "product_code": parsed.product_code,
                            "revision": parsed.revision,
                            "serial_number": parsed.serial_number,
                        },
                        "category_count": len(parsed.categories),
                        "categories": [category.kind for category in parsed.categories],
                        "end_offset": parsed.end_offset,
                    }
                )
            target_id = str(params.get("target_id") or "")
            if target_id:
                try:
                    target = self._get_asset(self.targets, target_id)[0]
                except KeyError:
                    pass
                else:
                    # Compare only the target range, excluding an odd BIN's adjacent byte.
                    response["comparison"] = compare_images(target, raw[:len(target)])
            return response
        if method == "eeprom_capacity":
            position = int(params["position"])
            if self._rust_session:
                self._require_rust_station_out_of_cycle(position)
            elif self.cycle_running:
                raise RuntimeError("读取 EEPROM 前必须先停止周期通信")
            size = self._submit(lambda backend: EepromService(backend).read_capacity(position))
            return {"size": size}
        if method == "eeprom_header":
            position = int(params["position"])
            if self._rust_session:
                self._require_rust_station_out_of_cycle(position)
            elif self.cycle_running:
                raise RuntimeError("读取 EEPROM 前必须先停止周期通信")
            fixed = self._submit(lambda backend: backend.eeprom_read_block(position, 0, 128).data)
            description = inspect_sii_header(fixed)
            header = fixed[:16]
            return {
                "header": header,
                "config_data": header[:14],
                "crc_valid": crc8(header) == 0,
                "size": description.capacity,
                "sii_status": description.status,
                "sii_error": description.error,
            }
        if method == "eeprom_backup":
            position = int(params["position"])
            if self._rust_session:
                self._require_rust_station_out_of_cycle(position)
            elif self.cycle_running:
                raise RuntimeError("导出 BIN 文件前必须先安全停止周期通信")
            self.cancel.clear()
            return self._submit(
                lambda backend: EepromService(backend).backup(
                    position,
                    Path(params["directory"]),
                    self._slave(position),
                    capacity=int(params["capacity"]) if params.get("capacity") is not None else None,
                    progress=self._progress,
                    cancel=self.cancel.is_set,
                ),
                timeout=300,
            )
        if method == "esi_library_list":
            library = Path(params["directory"]).resolve() if params.get("directory") else _default_esi_library_path()
            if library is None or not library.is_dir():
                return {"directory": str(library or ""), "entries": [], "errors": []}
            entries: list[dict[str, Any]] = []
            errors: list[dict[str, str]] = []
            sources = {item for item in library.iterdir() if item.is_file() and item.suffix.lower() in {".xml", ".bin"}}
            # Serialize concurrent listings and prune removed files from this directory.
            with self._library_lock:
                self._library_index.prune(library, sources)
                for cached_path in list(self._library_cache):
                    if cached_path.parent == library and cached_path not in sources:
                        self._library_cache.pop(cached_path)
                for source in sorted(sources, key=lambda item: item.name.casefold()):
                    try:
                        source_entries, error = self._library_source(source, refresh=bool(params.get("refresh")))
                        entries.extend(source_entries)
                        if error:
                            errors.append({"path": str(source), "error": error})
                    except Exception as exc:
                        errors.append({"path": str(source), "error": str(exc)})
                self._library_index.flush()
            return {"directory": str(library), "entries": entries, "errors": errors}
        if method == "esi_load":
            document = EsiParser().parse(Path(params["path"]))
            document_id = uuid.uuid4().hex
            self._remember_asset(self.documents, document_id, document, MAX_STORED_ESI_DOCUMENTS)
            return {
                "document_id": document_id,
                "path": document.path,
                "sha256": document.sha256,
                "vendor_id": document.vendor_id,
                "vendor_name": document.vendor_name,
                "devices": document.devices,
            }
        if method == "esi_config_save":
            # Serialize source edits and publish the saved document to future generators.
            document_id = str(params["document_id"])
            with self._asset_lock:
                document = save_config_data(self.documents[document_id], int(params["ordinal"]), str(params["config_data"]))
                self.documents[document_id] = document
            # Explicit saves invalidate even when filesystem timestamps are preserved.
            with self._library_lock:
                self._library_cache.pop(Path(document.path).resolve(), None)
                self._library_index.forget(Path(document.path).resolve())
                self._library_index.flush()
            return {
                "document_id": document_id,
                "path": document.path,
                "sha256": document.sha256,
                "vendor_id": document.vendor_id,
                "vendor_name": document.vendor_name,
                "devices": document.devices,
            }
        if method == "eeprom_bin_load":
            # Freeze file bytes at selection time, just like an XML-generated target.
            path = Path(params["path"]).resolve()
            size = path.stat().st_size
            if not size:
                raise ValueError("烧录文件不能为空")
            validate_eeprom_range(0, size + size % 2)
            raw = path.read_bytes()
            validate_eeprom_range(0, len(raw) + len(raw) % 2)
            selected_position = int(params["position"]) if params.get("position") else None
            selected_slave = self._slave(selected_position) if selected_position is not None else None
            target_id = uuid.uuid4().hex
            self._remember_asset(
                self.targets, target_id,
                (raw, None, self.session_id, selected_position, selected_slave),
                MAX_STORED_SII_TARGETS,
            )
            return {"target_id": target_id, "path": str(path), "size": len(raw),
                    "sha256": hashlib.sha256(raw).hexdigest()}
        if method == "eeprom_target_data":
            # Read the frozen target from memory without reopening its source or accessing hardware.
            raw = self._get_asset(self.targets, str(params["target_id"]))[0]
            return {"data": raw, "size": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                    **image_layout(raw)}
        if method == "sii_generate":
            document = self._get_asset(self.documents, str(params["document_id"]))
            ordinal = int(params["ordinal"])
            if not 0 <= ordinal < len(document.devices):
                raise ValueError("请明确选择一个有效的 XML Device")
            device = document.devices[ordinal]
            original_config_data = device.config_data
            if params.get("config_data") is not None:
                try:
                    config_data = bytes.fromhex(str(params["config_data"]))
                except ValueError as exc:
                    raise ValueError("ConfigData 必须是十六进制字节") from exc
                if not 1 <= len(config_data) <= 14:
                    raise ValueError("ConfigData 必须包含 1 到 14 个字节")
                # A shorter edit preserves the XML's remaining ESC configuration bytes.
                config_data += original_config_data[len(config_data):]
                device = dataclasses.replace(device, config_data=config_data)
            report: SiiGenerationReport = SiiGenerator().generate(device)
            target_id = uuid.uuid4().hex
            selected_position = int(params["position"]) if params.get("position") else None
            selected_slave = self._slave(selected_position) if selected_position is not None else None
            self._remember_asset(
                self.targets, target_id,
                (report.image, device, self.session_id, selected_position, selected_slave),
                MAX_STORED_SII_TARGETS,
            )
            parsed = SiiParser().parse(report.image)
            category_names = {
                0x000A: "Strings",
                0x001E: "General",
                0x0028: "FMMU",
                0x0029: "SyncManager",
                0x0032: "TxPDO",
                0x0033: "RxPDO",
                0x003C: "Distributed Clocks",
            }
            layout = [
                {
                    "kind": None,
                    "name": "Fixed SII area",
                    "offset": 0,
                    "length": SiiParser.CATEGORY_START,
                    "content": report.image[:32].hex(" ").upper(),
                },
                *(
                    {
                        "kind": category.kind,
                        "name": category_names.get(
                            category.kind,
                            "Vendor-specific" if category.kind >= 0x8000 else "Unknown",
                        ),
                        "offset": category.offset,
                        "length": 4 + len(category.payload),
                        "content": category.payload[:32].hex(" ").upper(),
                    }
                    for category in parsed.categories
                ),
                {
                    "kind": 0xFFFF,
                    "name": "End marker",
                    "offset": parsed.end_offset,
                    "length": 2,
                    "content": "FF FF",
                },
            ]
            return {
                "target_id": target_id,
                "size": len(report.image),
                "sha256": hashlib.sha256(report.image).hexdigest(),
                "supported": report.supported,
                "omitted": report.omitted,
                "layout": layout,
                "device": device,
                "original_config_data": original_config_data,
                "effective_config_data": device.config_data,
            }
        if method == "eeprom_flash":
            position = int(params["position"])
            slave = self._slave(position)
            if self._rust_session:
                self._require_rust_station_out_of_cycle(position)
            elif self.cycle_running:
                raise RuntimeError("必须先安全停止周期通信")
            target, device, target_session, target_position, _ = self._get_asset(self.targets, str(params["target_id"]))
            if target_session != self.session_id or target_position not in (None, position):
                raise RuntimeError("烧录失败：目标从站或连接已变化，请重新操作。")
            self.cancel.clear()
            details = {
                "position": position,
                "initial_state": slave.state.name,
                "target_sha256": hashlib.sha256(target).hexdigest(),
                "size": len(target),
                **({"vendor_id": device.vendor_id, "product_code": device.product_code,
                    "revision": device.revision} if device is not None else {}),
            }
            try:
                details["auto_init"] = False
                result = self._submit(
                    lambda backend: EepromService(
                        backend,
                        rediscovery_timeout_s=self.rediscovery_timeout_s,
                        rediscovery_poll_s=self.rediscovery_poll_s,
                    ).flash(
                        position,
                        target,
                        device,
                        auto_reset=bool(params.get("auto_reset", False)),
                        progress=self._progress,
                        cancel=self.cancel.is_set,
                    ),
                    timeout=900, write_position=position,
                )
            except BaseException as exc:
                self.audit.record("eeprom_flash", details, outcome="failed", error=str(exc))
                raise
            details.update(
                {
                    "image_success": result.image_success,
                    "rediscovered": result.rediscovered,
                    "reload_verified": result.reload_verified,
                }
            )
            self.audit.record(
                "eeprom_flash",
                details,
                outcome="succeeded" if result.image_success else "failed",
                error=None if result.image_success else result.image_verification,
            )
            if result.reset_sequence is not None:
                self.master_state.topology_changed((), "ESC 已复位，需要重新扫描总线")
                self._session_changed()
            return {"success": result.image_success, "result": result, "slaves": self.slaves}
        if method == "eeprom_restore":
            position = int(params["position"])
            slave = self._slave(position)
            if self._rust_session:
                self._require_rust_station_out_of_cycle(position)
            elif self.cycle_running:
                raise RuntimeError("必须先安全停止周期通信")
            self.cancel.clear()
            path = Path(params["path"])
            details = {"position": position, "path": str(path), "initial_state": slave.state.name}
            try:
                details["auto_init"] = False
                result = self._submit(
                    lambda backend: EepromService(
                        backend,
                        rediscovery_timeout_s=self.rediscovery_timeout_s,
                        rediscovery_poll_s=self.rediscovery_poll_s,
                    ).restore(
                        position,
                        path,
                        auto_reset=bool(params.get("auto_reset", False)),
                        progress=self._progress,
                        cancel=self.cancel.is_set,
                    ),
                    timeout=900, write_position=position,
                )
            except BaseException as exc:
                self.audit.record("eeprom_restore", details, outcome="failed", error=str(exc))
                raise
            details.update(
                {
                    "image_success": result.image_success,
                    "rediscovered": result.rediscovered,
                    "reload_verified": result.reload_verified,
                }
            )
            self.audit.record(
                "eeprom_restore",
                details,
                outcome="succeeded" if result.image_success else "failed",
                error=None if result.image_success else result.image_verification,
            )
            if result.reset_sequence is not None:
                self.master_state.topology_changed((), "ESC 已复位，需要重新扫描总线")
                self._session_changed()
            return {"success": result.image_success, "result": result, "slaves": self.slaves}
        raise ValueError(f"Unknown bridge method: {method}")

    def shutdown(self) -> None:
        if self._stopped.is_set():
            return
        self._stopped.set()
        with self._worker_lock:
            self.worker.shutdown()
        self._idle_monitor.join(timeout=1)


def _handle_request(
    runtime: BridgeRuntime,
    writer: JsonWriter,
    request: dict[str, Any],
    request_slots: threading.BoundedSemaphore | None = None,
) -> None:
    request_id = int(request.get("id", 0))
    method = str(request.get("method") or "")
    spec: CommandSpec | None = None
    try:
        try:
            spec = runtime.registry.require(method)
            if int(request.get("protocol", 0)) != runtime.registry.protocol_version:
                raise ValueError("bridge protocol version mismatch")
            request_session = request.get("session_id")
            result = runtime.dispatch(
                method,
                dict(request.get("params") or {}),
                session_id=int(request_session) if spec.lane == "hardware" and request_session is not None else None,
                deadline_at_ms=int(request["deadline_at_ms"])
                if request.get("deadline_at_ms") is not None
                else None,
            )
        except BaseException as exc:
            snapshot = runtime.snapshot()
            error = _structured_error(
                exc,
                request_id=request_id,
                method=method,
                spec=spec,
                session_id=snapshot["session_id"],
                snapshot=snapshot,
            )
            if isinstance(exc, StateRequestDisplayError) or error["user_message"] != error["message"]:
                logger.warning("Bridge request %s (%s) failed", request_id, method, exc_info=exc)
            writer.send(
                {
                    "type": "response",
                    "id": request_id,
                    "ok": False,
                    "error": error,
                }
            )
        else:
            snapshot = runtime.snapshot()
            writer.send(
                {
                    "type": "response",
                    "id": request_id,
                    "ok": True,
                    "result": result,
                    "session_id": snapshot["session_id"],
                    "snapshot": snapshot,
                }
            )
    finally:
        if request_slots is not None:
            request_slots.release()


def _open_pipe(path: str, *, mode: str, timeout_s: float = 10.0) -> Any:
    deadline = time.monotonic() + timeout_s
    while True:
        try:
            return open(path, mode, buffering=0)
        except OSError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.05)


def _heartbeat(runtime: BridgeRuntime, writer: JsonWriter, stopped: threading.Event) -> None:
    while not stopped.wait(1.0):
        writer.event(
            "heartbeat",
            {
                "session_id": runtime.session_id,
                "revision": runtime.master_state.snapshot().revision,
                "worker_state": runtime.worker.state.value,
                "queue_depth": runtime.worker.queue_depth,
            },
        )


def main() -> int:
    logging.basicConfig(level=logging.INFO, stream=sys.stderr,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    request_pipe_name = os.environ.get("BENCHCAT_REQUEST_PIPE")
    response_pipe_name = os.environ.get("BENCHCAT_RESPONSE_PIPE")
    if not request_pipe_name or not response_pipe_name:
        print(
            "BENCHCAT_REQUEST_PIPE and BENCHCAT_RESPONSE_PIPE are required",
            file=sys.stderr,
            flush=True,
        )
        return 2
    registry = load_command_registry()
    request_stream = _open_pipe(request_pipe_name, mode="rb")
    response_stream = _open_pipe(response_pipe_name, mode="wb")
    reader = IncrementalFrameReader(registry.max_frame_bytes)
    writer = JsonWriter(response_stream, registry.max_frame_bytes)
    mode = BackendMode(os.environ.get("BENCHCAT_MODE", BackendMode.REAL.value))
    runtime = BridgeRuntime(writer, mode, audit_path=default_audit_path(), library_index_path=default_library_index_path())
    try:
        runtime.worker.wait_ready(timeout_s=10.0)
    except BaseException:
        runtime.shutdown()
        request_stream.close()
        response_stream.close()
        raise
    stopped = threading.Event()
    heartbeat = threading.Thread(target=_heartbeat, args=(runtime, writer, stopped), daemon=True)
    heartbeat.start()
    pools = {
        "control": ThreadPoolExecutor(max_workers=2, thread_name_prefix="Bridge control"),
        "metadata": ThreadPoolExecutor(max_workers=2, thread_name_prefix="Bridge metadata"),
        # Hardware dispatches share _command_lock and therefore remain strictly
        # serialized before reaching the sole Master-owning Worker.
        "hardware": ThreadPoolExecutor(max_workers=4, thread_name_prefix="Bridge hardware"),
    }
    slots = {
        "control": threading.BoundedSemaphore(4),
        "metadata": threading.BoundedSemaphore(registry.metadata_queue),
        "hardware": threading.BoundedSemaphore(registry.hardware_queue),
    }
    writer.event(
        "ready",
        {"mode": runtime.mode.value, "protocol_version": registry.protocol_version},
    )
    try:
        while True:
            try:
                request = reader.read(request_stream, stopped=lambda: writer.failed)
            except (FrameError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                writer.event("protocol_error", str(exc))
                continue
            except EOFError:
                break
            method = str(request.get("method") or "")
            try:
                spec = registry.require(method)
            except ValueError as exc:
                snapshot = runtime.snapshot()
                writer.send(
                    {
                        "type": "response",
                        "id": int(request.get("id", 0)),
                        "ok": False,
                        "error": _structured_error(
                            exc,
                            request_id=int(request.get("id", 0)),
                            method=method,
                            spec=None,
                            session_id=snapshot["session_id"],
                            snapshot=snapshot,
                        ),
                    }
                )
                continue
            lane_slots = slots[spec.lane]
            if not lane_slots.acquire(blocking=False):
                error = RuntimeError(f"{spec.lane} queue is full")
                snapshot = runtime.snapshot()
                writer.send(
                    {
                        "type": "response",
                        "id": int(request.get("id", 0)),
                        "ok": False,
                        "error": _structured_error(
                            error,
                            request_id=int(request.get("id", 0)),
                            method=method,
                            spec=spec,
                            session_id=snapshot["session_id"],
                            snapshot=snapshot,
                        ),
                    }
                )
                continue
            if spec.lane == "hardware" and spec.mutating and request.get("session_id") is None:
                request["session_id"] = runtime.session_id
            writer.send({"type": "accepted", "id": int(request.get("id", 0)), "lane": spec.lane})
            if method == "shutdown":
                _handle_request(runtime, writer, request, lane_slots)
                break
            pools[spec.lane].submit(_handle_request, runtime, writer, request, lane_slots)
    finally:
        stopped.set()
        runtime.shutdown()
        for pool in pools.values():
            pool.shutdown(wait=False, cancel_futures=True)
        writer.close()
        request_stream.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
