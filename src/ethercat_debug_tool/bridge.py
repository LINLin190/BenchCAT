from __future__ import annotations

import base64
import dataclasses
import errno
import hashlib
import itertools
import json
import logging
import os
import queue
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
from .infrastructure.diagnostics import diagnostic_environment, export_diagnostics
from .backends.base import DEFAULT_STATE_TRANSITION_TIMEOUT_US, CommunicationError, EnvironmentError
from .backends.ethercat_backend import (
    AlControlWriteError,
    EthercatBackend,
    ReconfigResult,
    StateReadFailure,
    StateRequestFailure,
    StateTransitionTimeoutError,
    TopologyChangedError,
    al_state_reached,
)
from .backends.rust_bus import (
    RustAlError,
    RustCoeInfoUnavailable,
    RustCoeUnsupported,
    RustDcSyncError,
    RustIsolationError,
    RustLayoutError,
    RustNotConfigured,
    RustNotInCycle,
    RustNotSent,
    RustOutputLength,
    RustSdoAbort,
    RustStationAddressError,
    RustTransitionTimeout,
    RustUnconfirmed,
    RustUnsupportedLayoutError,
)
from .command_registry import CommandSpec, load_command_registry
from .esc_profiles.profiles import ProfileRegistry
from .esi import EsiDevice, EsiDocument, EsiEntry, EsiObjectEntry, EsiParser, EsiPdo
from .esi.coe_dictionary import dictionary_from_esi
from .esi.config_editor import EsiConfigSaveError, save_config_data
from .framing import (
    FrameError,
    IncrementalFrameReader,
    TruncatedFrameError,
    WindowsPipeReader,
    write_frame,
)
from .infrastructure import AuditLogger, default_audit_path
from .infrastructure.frame_capture import trace_directory
from .infrastructure.library_index import LibraryIndex, default_library_index_path
from .master_state import MasterStateMachine, StaleMasterSession
from .models import AccessSemantics, EtherCatState, OperationProgress, PdoDirection, PdoEntry, ProcessDataSnapshot, SlaveInfo
from .services.eeprom_service import EepromReadbackError, EepromService, EepromWriteError, compare_images
from .services.pdo_assignment import (
    ASSIGNMENT,
    INTERRUPT_ERRORS,
    DriveBlocked,
    PdoError,
    check_drive,
    read_options,
    read_records,
    validate_changes,
)
from .services.sync_mapping import read_sync_mapping
from .services.manual_service import manual_references
from .services.register_service import RegisterService, RegisterWritePlan, ResetService
from .sii.generator import SiiGenerationReport, SiiGenerator
from .sii.layout import image_layout
from .sii.parser import MAX_EEPROM_BYTES, SiiParser, crc8, inspect_sii_header
from .worker import EtherCatWorker
from .worker.ethercat_worker import Priority, WorkerEvent, WorkerState

AUTO_SCAN_ADAPTER_TIMEOUT_S = 4.0
MAX_STORED_ESI_DOCUMENTS = 64
MAX_STORED_SII_TARGETS = 64
MAX_STORED_WRITE_PLANS = 64
MAX_STORED_LIBRARY_SOURCES = 256
PROCESS_DATA_UI_INTERVAL_S = 0.1
EEPROM_PROGRESS_UI_INTERVAL_S = 0.1
CANCELLABLE_EEPROM_COMMANDS = {"eeprom_flash", "eeprom_restore", "eeprom_read", "eeprom_backup"}
MANUAL_STATE_REQUEST_TIMEOUT_US = 2_000_000
# The host allows 5 s for a clean exit.
EXIT_STATE_REQUEST_TIMEOUT_US = 500_000
RUST_STOP_FOR_SAFE_OP = "请先将该从站切换到 SAFEOP"
RUST_WHOLE_CYCLE_FAULT = "周期通信已中断，请刷新状态"
_WHOLE_CYCLE_FAULTS = {
    "media_disconnected": "周期通信中断：网线断开，请检查网线和从站电源",
    "timeout": "周期通信中断：从站没有返回数据，请刷新状态",
}
_STATION_FAULTS = {
    "al_state": "AL 状态异常，请看概览",
    "wkc_mismatch": "WKC 错误，请刷新状态",
    "station_address": "站地址无应答，请检查从站后重新扫描",
    "timeout": "没有收到返回帧，请检查连接",
}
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
    detail = getattr(exc, "detail", None)
    if detail:
        if detail.startswith("邮箱没有响应，读不到"):
            return f"从站 {position} 的{detail.replace(':00）', '）')}"
        if detail.startswith("从站 "):
            return detail
        if detail.startswith(("读取", "写入", "PDO ", "SM", "FMMU", "邮箱", "SDO", "SII")):
            return f"从站 {position}：{detail}"
    return f"从站 {position}：无法确认输入和输出配置，未能切换到 SAFEOP"


def _rust_unsupported_layout_message(exc: BaseException, position: int | None = None) -> str:
    if position is None:
        position = getattr(exc, "position", None)
    if position is None:
        return str(exc)
    return f"不支持从站 {position} 的过程数据配置"


def _dc_period_message(position: int) -> str:
    return f"从站 {position} 的 DC 同步需要至少 4 ms 周期，请在“设置”中修改"


def _rust_cycle_fault_message(payload: Any) -> str:
    if isinstance(payload, dict):
        positions = payload.get("positions") or []
        if payload.get("reason") == "dc_safe_op":
            return "；".join(f"从站 {int(position)} 时钟同步已中断，已切换到 SAFEOP" for position in positions)
        if payload.get("reason") == "dc_lost":
            return "；".join(f"从站 {int(position)} 时钟同步已中断，请刷新状态" for position in positions)
        if positions:
            stations = "、".join(str(int(position)) for position in positions)
            return f"从站 {stations} 已退出周期通信：{_STATION_FAULTS.get(payload.get('reason'), '请刷新状态')}"
        return _WHOLE_CYCLE_FAULTS.get(payload.get("reason"), RUST_WHOLE_CYCLE_FAULT)
    if isinstance(payload, str):
        return payload
    return RUST_WHOLE_CYCLE_FAULT


_COE_TYPE_NAMES: dict[int, str] = {
    0x0001: "BOOL",
    0x0002: "SINT",
    0x0003: "INT",
    0x0004: "DINT",
    0x0005: "USINT",
    0x0006: "UINT",
    0x0007: "UDINT",
    0x0008: "REAL",
    0x0009: "STRING",
    0x000A: "OCTET_STRING",
    0x000B: "WSTRING",
    0x000F: "DOMAIN",
    0x0010: "INT24",
    0x0011: "LREAL",
    0x0015: "LINT",
    0x0016: "UINT24",
    0x001B: "ULINT",
}


def _coe_data_type_name(data_type: int) -> str | None:
    if 0x0030 <= data_type <= 0x0037:
        return f"BIT{data_type - 0x002F}"
    return _COE_TYPE_NAMES.get(data_type)


def _enrich_pdo_entries(
    entries: list[PdoEntry], pdos: tuple[EsiPdo, ...], objects: tuple[EsiObjectEntry, ...],
) -> list[PdoEntry]:
    # Prefer the entry in the same PDO; a remapped object may come from another PDO of this direction.
    # Module-based ESI files keep PDOs under slots, so the object dictionary is the last fallback.
    pdo_names: dict[int, str] = {}
    exact: dict[tuple[int, int, int], EsiEntry] = {}
    by_object: dict[tuple[int, int], EsiEntry | EsiObjectEntry] = {}
    for pdo in pdos:
        if pdo.name:
            pdo_names.setdefault(pdo.index, pdo.name)
        for item in pdo.entries:
            if item.index:
                exact.setdefault((pdo.index, item.index, item.subindex), item)
                by_object.setdefault((item.index, item.subindex), item)
    for item in objects:
        by_object.setdefault((item.index, item.subindex), item)
    enriched: list[PdoEntry] = []
    for entry in entries:
        pdo_name = entry.pdo_name or pdo_names.get(entry.pdo_index)
        if entry.index == 0:
            enriched.append(dataclasses.replace(entry, pdo_name=pdo_name, name=None, data_type=None))
            continue
        match = (
            exact.get((entry.pdo_index, entry.index, entry.subindex))
            or by_object.get((entry.index, entry.subindex))
        )
        name = entry.name or (match.name or None if match else None)
        data_type = entry.data_type or (match.data_type or None if match else None)
        enriched.append(dataclasses.replace(entry, pdo_name=pdo_name, name=name, data_type=data_type))
    return enriched


def _apply_sdo_info_to_pdo_entries(
    entries: list[PdoEntry],
    entry_info: dict[tuple[int, int], tuple[str | None, str | None]],
    object_names: dict[int, str],
) -> list[PdoEntry]:
    enriched: list[PdoEntry] = []
    for entry in entries:
        pdo_name = entry.pdo_name or object_names.get(entry.pdo_index)
        if entry.index == 0:
            enriched.append(dataclasses.replace(entry, pdo_name=pdo_name))
            continue
        sdo_name, sdo_type = entry_info.get((entry.index, entry.subindex), (None, None))
        enriched.append(dataclasses.replace(
            entry,
            pdo_name=pdo_name,
            name=entry.name or sdo_name,
            data_type=entry.data_type or sdo_type,
        ))
    return enriched


class BinSizeError(ValueError):
    pass


def _read_bin(path: Path) -> bytes:
    # One extra byte distinguishes an exact fit from an oversized file.
    with path.open("rb") as source:
        raw = source.read(MAX_EEPROM_BYTES + 1)
    if not raw:
        raise BinSizeError("BIN 是空文件")
    if len(raw) > MAX_EEPROM_BYTES:
        raise BinSizeError("BIN 超过 128 KB，请选择较小的文件")
    return raw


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
    if isinstance(value, EsiDevice):
        return {field.name: (base64.b64encode(value.icon).decode("ascii") if value.icon else "")
                if field.name == "icon" else _json_value(getattr(value, field.name))
                for field in dataclasses.fields(value) if field.name != "slots"}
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


def _scan_with_link(backend: Any, on_discovered: Callable[[list[Any]], None]) -> tuple[list[Any], bool | None]:
    slaves = list(backend.scan(on_discovered))
    return slaves, None if slaves else backend.scan_link_up


def _scan_adapter(
    backend: Any,
    adapter_name: str,
    on_discovered: Callable[[list[Any]], None],
    probe_only: bool,
) -> tuple[dict[str, Any], list[Any]]:
    """Run one bounded-by-caller adapter attempt and leave it connected only on success."""
    started = time.perf_counter()
    attempt: dict[str, Any] = {"adapter": adapter_name, "slave_count": 0, "probe_only": probe_only}
    slaves: list[Any] = []
    if backend.connected:
        backend.disconnect()
    try:
        if probe_only:
            attempt["slave_count"], attempt["link_up"] = backend.probe_adapter(adapter_name)
        else:
            backend.connect(adapter_name)
            slaves, attempt["link_up"] = _scan_with_link(backend, on_discovered)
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


class JsonWriter:
    """Single-owner response-pipe writer with bounded, non-blocking producers."""

    def __init__(
        self, stream: Any | None = None, max_frame_bytes: int | None = None,
        *, on_failure: Callable[[], None] | None = None,
    ) -> None:
        self._stream = stream
        self._on_failure = on_failure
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
            if self._on_failure is not None:
                self._on_failure()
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


def _pdo_interrupted(exc: BaseException) -> bool:
    if _find_exception(exc, INTERRUPT_ERRORS):
        return True
    failure = _find_exception(exc, StateReadFailure)
    return isinstance(failure, StateReadFailure) and any(
        s.state_error_kind == "link_disconnected" for s in failure.slaves
    )


class BridgePreconditionError(RuntimeError):
    """Raised when a request is refused before it reaches the hardware."""


class EepromExclusiveError(RuntimeError):
    """Raised when a hardware command is rejected during an EEPROM write/restore."""


class CoeDictionaryUnavailable(CommunicationError):
    pass


class StateRequestDisplayError(CommunicationError):
    """A state request failure phrased for the ordinary user notification."""

    def __init__(self, message: str, details: dict[str, Any] | None = None, operation_result: str = "failed") -> None:
        super().__init__(message)
        self.details = details
        self.operation_result = operation_result


_OPERATION_LABELS = {
    "enumerate_adapters": "重新加载网卡",
    "auto_scan": "自动扫描",
    "connect": "连接网卡",
    "disconnect": "断开连接",
    "scan": "扫描从站",
    "read_states": "刷新状态",
    "request_state": "状态请求",
    "clear_error": "清除错误",
    "reconfig": "重新配置",
    "register_reset": "复位 ESC",
    "stop_cycle": "停止周期通信",
    "set_output": "写入输出",
    "set_output_entry": "写入输出变量",
    "set_curve": "设置曲线变量",
    "export_curve": "导出 CSV",
    "coe_dictionary": "读取对象字典",
    "sdo_read_batch": "读取对象值",
    "pdo_mapping": "读取 PDO 映射",
    "pdo_options": "读取 PDO 分配",
    "pdo_assign": "应用 PDO 分配",
    "bus_topology": "读取总线拓扑",
    "bus_counters": "读取错误计数",
    "clear_counters": "清零错误计数",
    "frame_stats": "读取主站帧统计",
    "clear_frame_stats": "清零主站帧统计",
}


# These messages say what to do themselves: automatic reads leave no history entry,
# and the EEPROM page shows them as its result.
_FAILURE_MESSAGES = {
    "bus_topology": "拓扑读取失败，请在总线页点“刷新拓扑”",
    "sync_mapping": "同步与映射读取失败，请刷新状态",
    "sdo_read_batch": "对象值读取失败，请检查连接",
    "bus_counters": "错误计数读取失败，请检查连接",
    "frame_stats": "主站帧统计读取失败，请检查网卡连接",
    "eeprom_read": "读取 EEPROM 失败，请检查连接后重试",
    "eeprom_backup": "导出 BIN 失败，请检查连接和保存位置后重试",
    "eeprom_flash": "烧录未完成，请重新读取从站确认",
}


def _state_read_message(slaves: list[SlaveInfo]) -> str:
    failed = [slave for slave in slaves if slave.state_error]
    if any(slave.state_error_kind == "link_disconnected" for slave in failed):
        return "网卡没有链路，请检查网线和从站电源"
    silent = [slave for slave in failed if slave.state_error_kind == "no_response"]
    others = [slave for slave in failed if slave not in silent]
    parts = []
    if silent:
        # Without a returned frame there is no WKC to report.
        wkc = "（WKC=0）" if all("WKC=0" in slave.state_error for slave in silent) else ""
        parts.append(f"从站 {'、'.join(str(slave.position) for slave in silent)} 无应答{wkc}")
    if others:
        parts.append(f"从站 {'、'.join(str(slave.position) for slave in others)} 状态读取失败")
    return "；".join(parts) + "，请检查连接"


# Describe missing XML sources explicitly while preserving other operation errors.
def _user_error_message(exc: BaseException, code: str, method: str, mutating: bool) -> str:
    if method == "diagnostic_export":
        if isinstance(exc, PermissionError):
            return "没有写入权限，请选择其他文件夹"
        if isinstance(exc, FileNotFoundError):
            return "找不到保存位置，请重新选择文件夹"
        if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
            return "磁盘空间不足，请选择其他保存位置"
        return "导出失败，请检查保存位置和磁盘空间"
    if code == "EEPROM_WRITE_INTERRUPTED":
        return "写入中断，EEPROM 可能只写入了一部分，请检查连接后重新烧录"
    if code == "EEPROM_READBACK_FAILED":
        return "已写入，但没有读回来核对，请检查连接后重新读取"
    if isinstance(exc, PdoError):
        return str(exc)
    if method in {"sdo_read", "sdo_write"}:
        abort = _find_exception(exc, RustSdoAbort)
        if isinstance(abort, RustSdoAbort):
            action = "写入" if method == "sdo_write" else "读取"
            return f"从站拒绝{action}：{abort.desc}（0x{abort.abort_code:08X}）"
    if code == "ISOLATION_FAILED":
        return f"隔离网卡失败（{exc}）"
    if code == "PRECONDITION":
        return str(exc)
    if isinstance(exc, (CoeDictionaryUnavailable, RustCoeUnsupported)):
        return str(exc)
    if isinstance(exc, (EsiConfigSaveError, BinSizeError)):
        return str(exc)
    if isinstance(exc, RustStationAddressError):
        position = getattr(exc, "position", None)
        return (
            f"无法确认从站 {position} 的站地址，请重新扫描"
            if position is not None else str(exc)
        )
    if isinstance(exc, (StateRequestDisplayError, TopologyChangedError)):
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
        return _state_read_message(exc.slaves)
    if isinstance(exc, EnvironmentError):
        return str(exc)
    if code == "CANCELLED":
        return "操作已取消"
    if code == "EEPROM_BUSY":
        return "EEPROM 操作正在进行，请等待完成后再操作"
    if code == "SESSION_CHANGED":
        return "从站列表已更新，请重新操作"
    if code == "QUEUE_FULL":
        return "操作过多，请等当前操作完成后重试"
    if code == "WORKER_STALLED":
        return "通信服务无响应，请重启软件"
    if method in {"esi_load", "eeprom_bin_load"} and (
        isinstance(exc, FileNotFoundError) or isinstance(exc.__cause__, FileNotFoundError)
    ):
        kind = "XML" if method == "esi_load" else "BIN"
        return f"未找到该 {kind} 文件，请检查文件是否存在"
    action = _OPERATION_LABELS.get(method)
    if action is None:
        if method.startswith("eeprom_"):
            action = "EEPROM 操作"
        elif method.startswith("register_"):
            action = "寄存器操作"
        elif method.startswith("sdo_"):
            action = "SDO 操作"
        elif method.startswith(("esi_", "sii_")):
            action = "XML 操作"
        else:
            action = "当前操作"
    rust_reason = _find_exception(exc, RustNotSent) or _find_exception(
        exc, (RustNotInCycle, RustAlError, RustNotConfigured)
    )
    if rust_reason is not None:
        return f"{action}失败：{rust_reason}"
    if method == "sdo_write" and code == "COMMUNICATION":
        return "没有收到应答，请重新读取，确认是否写入"
    if mutating and code == "COMMUNICATION" and method not in _FAILURE_MESSAGES:
        return f"无法确认{action}结果，请先刷新状态"
    if code == "VALIDATION":
        return f"{action}失败，请检查输入参数"
    return _FAILURE_MESSAGES.get(method, f"{action}失败，详情见“消息”")


def _structured_error(
    exc: BaseException,
    *,
    request_id: int,
    method: str,
    spec: CommandSpec | None,
    session_id: int,
    snapshot: Any | None = None,
) -> dict[str, Any]:
    if (method in {"auto_scan", "enumerate_adapters"} and isinstance(exc, EnvironmentError)
            and not (Path(os.environ["SystemRoot"]) / "System32" / "Npcap" / "wpcap.dll").exists()):
        code = "NPCAP_MISSING"
    elif isinstance(exc, RustIsolationError):
        code = "ISOLATION_FAILED"
    elif isinstance(exc, BridgePreconditionError):
        code = "PRECONDITION"
    elif isinstance(exc, StateRequestDisplayError):
        code = "STATE_REQUEST_FAILED"
    elif isinstance(exc, StateReadFailure):
        code = "STATE_READ_FAILED"
    elif exc.__class__.__name__ == "EepromOperationCancelled":
        code = "CANCELLED"
    elif isinstance(exc, EepromExclusiveError):
        code = "EEPROM_BUSY"
    elif isinstance(exc, EepromWriteError) and (
        exc.words_written or _find_exception(exc, (RustNotSent, TopologyChangedError)) is None
    ):
        code = "EEPROM_WRITE_INTERRUPTED"
    elif isinstance(exc, EepromReadbackError):
        code = "EEPROM_READBACK_FAILED"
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
        RustOutputLength, RustAlError, RustNotSent, RustSdoAbort, StateRequestDisplayError, EnvironmentError,
    )) is not None
    error = {
        "code": code,
        "message": str(exc),
        "user_message": _user_error_message(exc, code, method, mutating),
        "category": (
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
    if code == "NPCAP_MISSING":
        error["user_message"] = "未检测到 Npcap，请从 npcap.com 下载安装，再点“重新加载网卡”"
    if isinstance(exc, RustIsolationError):
        error["adapter_label"] = exc.adapter_label
    if isinstance(exc, StateRequestDisplayError):
        error["details"] = exc.details
        error["operation_result"] = exc.operation_result
    if method == "pdo_assign":
        result = "unknown" if _pdo_interrupted(exc) else getattr(exc, "assignment_result", "unchanged")
        error["details"] = {**(error.get("details") or {}), "assignment_result": result}
        if isinstance(exc, DriveBlocked):
            error["details"]["blocked"] = "drive"
        error["operation_result"] = "unknown" if result == "unknown" else "failed"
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
        *,
        backend_factory: Callable[[], Any] = EthercatBackend,
        audit_path: Path | None = None,
        library_index_path: Path | None = None,
        rediscovery_timeout_s: float = 3.0,
        rediscovery_poll_s: float = 0.1,
    ) -> None:
        self.writer = writer
        self.registry = load_command_registry()
        self.master_state = MasterStateMachine()
        self._trace_directory = trace_directory()
        self._trace_operations = itertools.count(1) if self._trace_directory is not None else None
        # Per thread, so watch and idle tasks submitted meanwhile keep their own identity.
        self._frame_operation = threading.local()
        self._backend_factory = backend_factory
        self._events_ready = threading.Event()
        self.worker = self._new_worker()
        self.cancel = threading.Event()
        self.documents: dict[str, Any] = {}
        self.targets: dict[str, tuple[bytes, Any, int, int | None, SlaveInfo | None]] = {}
        self.write_plans: dict[str, _StoredRegisterPlan] = {}
        self._asset_lock = threading.Lock()
        self._library_lock = threading.Lock()
        self._library_cache: dict[Path, tuple[tuple[int, int], list[dict[str, Any]], str | None]] = {}
        self._esi_doc_cache: dict[Path, tuple[tuple[int, int], EsiDocument]] = {}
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
        self._eeprom_mismatches: set[int] = set()
        self._cycle_positions: set[int] = set()
        self._event_apply_lock = threading.RLock()
        self._next_process_data_at = 0.0
        self._last_dc_reference: int | None = None
        self._worker_lock = threading.Lock()
        self._active_hardware_session: int | None = None
        self._worker_stalled = False
        self._isolated = False
        self._last_scan: dict[str, Any] | None = None
        self._closing = threading.Event()
        self._stopped = threading.Event()
        self._events = threading.Thread(target=self._event_loop, name="Bridge events", daemon=True)
        self._events.start()
        self._idle_monitor = threading.Thread(target=self._idle_monitor_loop, name="Idle bus monitor", daemon=True)
        self._idle_monitor.start()

    def _new_worker(self) -> EtherCatWorker:
        worker = EtherCatWorker(
            self._backend_factory,
            queue_limit=load_command_registry().hardware_queue,
            trace_dir=self._trace_directory,
            events_ready=self._events_ready,
        )
        worker.start()
        return worker

    @property
    def connected(self) -> bool:
        return self.master_state.snapshot().connected

    @property
    def cycle_running(self) -> bool:
        return bool(self._cycle_positions)

    @property
    def slaves(self) -> list[Any]:
        return list(self.master_state.snapshot().slaves)

    @property
    def session_id(self) -> int:
        return self.master_state.session_id

    def snapshot(self) -> dict[str, Any]:
        snapshot = self.master_state.snapshot()
        cycle_positions = sorted(self._cycle_positions)
        return {
            "phase": snapshot.phase.value,
            "adapter": snapshot.adapter,
            "connected": snapshot.connected,
            "cycle_running": bool(cycle_positions),
            "cycle_positions": cycle_positions,
            "cycle_run_id": snapshot.cycle_run_id if cycle_positions else None,
            "slaves": [
                {**_json_value(slave), "eeprom_readback_mismatch": True}
                if slave.position in self._eeprom_mismatches else slave
                for slave in snapshot.slaves
            ],
            "session_id": snapshot.session_id,
            "revision": snapshot.revision,
            "last_error": snapshot.last_error,
            "last_scan": self._last_scan,
            "worker_healthy": not self._worker_stalled,
            "worker_state": self.worker.state.value,
            "isolated": snapshot.connected and self._isolated,
            "queue_depth": self.worker.queue_depth,
        }

    def _publish_snapshot(self) -> None:
        snapshot = self.snapshot()
        self.writer.event("bus_snapshot", snapshot, snapshot["session_id"])

    def _session_changed(self) -> None:
        self.write_plans.clear()
        self._eeprom_mismatches.clear()
        self._cycle_positions.clear()
        self._last_dc_reference = None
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
        self._session_changed()
        self.writer.event(
            "worker_stalled", {"reason": reason, "session_id": self.session_id}, self.session_id
        )

    def _event_loop(self) -> None:
        while True:
            self._events_ready.wait()
            # Clear before draining so events arriving during the drain can wake us again.
            self._events_ready.clear()
            if self._stopped.is_set():
                return
            self._drain_rust_events()

    def _drain_rust_events(self) -> None:
        limit = 100
        with self._worker_lock:
            worker = self.worker
        with self._event_apply_lock:
            while not self._stopped.is_set():
                events = worker.poll_events(limit)
                self._apply_worker_events(events)
                if len(events) < limit:
                    break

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
                self._next_process_data_at = 0.0
        elif running:
            self.master_state.cycle_stopped(self.slaves, expected_session=session_id)

    def _apply_worker_events(self, events: list[WorkerEvent]) -> None:
        for event in events:
            try:
                if event.session_id is not None and event.session_id != self.session_id:
                    continue
                payload = event.payload
                if event.kind == "process_data":
                    cycle_run_id = self.master_state.snapshot().cycle_run_id
                    dc_snapshot = payload.dc_reference is not None or self._last_dc_reference is not None
                    if (cycle_run_id is None or not self._cycle_positions) and not dc_snapshot:
                        continue
                    # Keep bus exchange timing independent of display updates.
                    now = time.monotonic()
                    if now < self._next_process_data_at and payload.dc_reference == self._last_dc_reference:
                        continue
                    self._next_process_data_at = now + PROCESS_DATA_UI_INTERVAL_S
                    self._last_dc_reference = payload.dc_reference
                    payload = dataclasses.replace(payload, cycle_run_id=cycle_run_id)
                # Start/stop results are committed by the command lane. A delayed
                # event must not overwrite a subsequent requested slave state.
                if event.kind == "cycle_fault":
                    positions = self._event_positions(event)
                    message = _rust_cycle_fault_message(payload)
                    if positions:
                        self.master_state.cycle_error(message, expected_session=event.session_id)
                        payload = {"message": message, "positions": sorted(positions)}
                    else:
                        self._cycle_positions.clear()
                        self.master_state.cycle_faulted(message, expected_session=event.session_id)
                        payload = message
                elif event.kind == "slaves_changed":
                    if self.master_state.states_updated(
                        event.payload or (), expected_session=event.session_id,
                        preserve_error=True,
                    ):
                        self.write_plans.clear()
                elif event.kind in {"cycle_started", "cycle_stopped", "cycle_members"}:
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
        while not self._closing.wait(0.5):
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
            if (self._closing.is_set() or self._worker_stalled or self._eeprom_exclusive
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
                    raise StaleMasterSession("从站列表已更新，请重新操作")
                if write_position is not None and isinstance(backend, EthercatBackend):
                    backend.check_write_topology(write_position or None)
                if callable(action):
                    return action(backend, *args, **kwargs)
                return getattr(backend, action)(*args, **kwargs)

            operation = checked_write
        with self._worker_lock:
            if self._worker_stalled:
                raise RuntimeError(
                    "通信服务超时无响应，请重启软件"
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
            # the backend may still be blocked in a native call; fail subsequent
            # requests immediately instead of building a minutes-long queue.
            if not future.cancel() and fault_on_timeout:
                self._fault_worker(f"通信服务操作超时（{timeout:g} 秒）")
            raise TimeoutError(f"通信服务操作超时（{timeout:g} 秒）") from exc

    def _auto_scan(self, preferred_adapter: str, allow_isolation: bool = False) -> dict[str, Any]:
        adapters = list(self._submit("enumerate_adapters"))
        ordered = [item for item in adapters if item.name == preferred_adapter]
        ordered.extend(item for item in adapters if item.name != preferred_adapter and item.physical_ethernet)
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

                def scan_adapter(backend: Any, name: str = item.name) -> tuple[dict[str, Any], list[Any]]:
                    return _scan_adapter(backend, name, on_discovered, name != preferred_adapter)

                attempt, slaves = self._submit(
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
                isolated = False
                try:
                    authorized = allow_isolation and self._submit("isolation_authorized")
                except BaseException as exc:
                    if isinstance(exc, RustIsolationError):
                        exc.adapter_label = description
                    self._submit("disconnect")
                    raise
                if authorized:
                    self._submit("disconnect")
                    try:
                        isolated = self._submit("connect", item.name, True, timeout=90)
                    except RustIsolationError as exc:
                        exc.adapter_label = description
                        raise
                    try:
                        slaves, attempt["link_up"] = self._submit(
                            _scan_with_link, on_discovered,
                            timeout=AUTO_SCAN_ADAPTER_TIMEOUT_S,
                            fault_on_timeout=False,
                        )
                    except BaseException:
                        self._submit("disconnect", timeout=90)
                        raise
                    attempt["slave_count"] = len(slaves)
                    if not slaves:
                        self._submit("disconnect", timeout=90)
                        continue
                return {
                    "adapters": adapters,
                    "selected_adapter": item.name,
                    "connected": bool(slaves),
                    "slaves": slaves,
                    "attempts": attempts,
                    "isolated": isolated and bool(slaves),
                }

        selected = ordered[0].name if ordered else ""
        return {
            "adapters": adapters,
            "selected_adapter": selected,
            "connected": False,
            "slaves": [],
            "attempts": attempts,
            "isolated": False,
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
                raw = _read_bin(source)
                entries.append({
                    "path": str(source), "sha256": hashlib.sha256(raw).hexdigest(),
                    "vendor_id": 0, "vendor_name": "", "ordinal": -1,
                    "device_name": "原始 BIN", "type_name": "原始 BIN",
                    "product_code": 0, "revision": 0, "byte_size": len(raw), "config_data": b"", "icon": "",
                })
            else:
                document = EsiParser().parse(source)
                entries = [{
                    "path": str(document.path), "sha256": document.sha256,
                    "vendor_id": document.vendor_id, "vendor_name": document.vendor_name,
                    "ordinal": device.ordinal, "device_name": device.name, "type_name": device.type_name,
                    "product_code": device.product_code, "revision": device.revision,
                    "byte_size": device.byte_size, "config_data": device.config_data,
                    "icon": base64.b64encode(device.icon).decode("ascii") if device.icon else "",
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

    def _list_esi_library(self, directory: Path | None = None, *, refresh: bool = False) -> dict[str, Any]:
        library = directory.resolve() if directory is not None else _default_esi_library_path()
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
            for cached_path in list(self._esi_doc_cache):
                if cached_path.parent == library and cached_path not in sources:
                    self._esi_doc_cache.pop(cached_path)
            for source in sorted(sources, key=lambda item: item.name.casefold()):
                try:
                    source_entries, error = self._library_source(source, refresh=refresh)
                    entries.extend(source_entries)
                    if error:
                        errors.append({"path": str(source), "error": error})
                except Exception as exc:
                    errors.append({"path": str(source), "error": str(exc)})
            self._library_index.flush()
        return {"directory": str(library), "entries": entries, "errors": errors}

    def _parse_esi_cached(self, path: Path) -> EsiDocument:
        source = path.resolve()
        stat = source.stat()
        stamp = (stat.st_mtime_ns, stat.st_size)
        with self._library_lock:
            cached = self._esi_doc_cache.get(source)
            if cached is not None and cached[0] == stamp:
                return cached[1]
        document = EsiParser().parse(source)
        after = source.stat()
        if stamp == (after.st_mtime_ns, after.st_size):
            with self._library_lock:
                self._esi_doc_cache.pop(source, None)
                self._esi_doc_cache[source] = (stamp, document)
                if len(self._esi_doc_cache) > MAX_STORED_ESI_DOCUMENTS:
                    self._esi_doc_cache.pop(next(iter(self._esi_doc_cache)))
        return document

    def _matching_esi_device_with_exact(self, position: int) -> tuple[EsiDevice | None, bool]:
        slave = self._slave(position)
        if slave.identity_valid is False:
            logger.info("Skipping ESI match for slave %s: identity is invalid", position)
            return None, False
        identity = slave.identity
        vendor_id = int(identity.vendor_id)
        product_code = int(identity.product_code)
        revision = int(identity.revision)
        try:
            entries = self._list_esi_library()["entries"]
            fallback: dict[str, Any] | None = None
            selected: dict[str, Any] | None = None
            for item in entries:
                if int(item.get("ordinal", -1)) < 0:
                    continue
                if int(item["vendor_id"]) != vendor_id or int(item["product_code"]) != product_code:
                    continue
                if int(item["revision"]) == revision:
                    selected = item
                    break
                if fallback is None:
                    fallback = item
            exact = selected is not None
            selected = selected or fallback
            if selected is None:
                logger.info(
                    "No ESI match for slave %s (vendor=0x%08X product=0x%08X rev=0x%08X)",
                    position, vendor_id, product_code, revision,
                )
                return None, False
            document = self._parse_esi_cached(Path(selected["path"]))
            ordinal = int(selected["ordinal"])
            device = next((item for item in document.devices if item.ordinal == ordinal), None)
            if device is None:
                logger.info("ESI device ordinal %s not found in %s for slave %s", ordinal, selected["path"], position)
                return None, False
            return device, exact
        except Exception as exc:
            logger.info("ESI lookup failed for slave %s: %s", position, exc)
            return None, False

    def _matching_esi_device(self, position: int) -> EsiDevice | None:
        return self._matching_esi_device_with_exact(position)[0]

    def _enrich_pdo_from_sdo_info(
        self, position: int, rx: list[PdoEntry], tx: list[PdoEntry]
    ) -> tuple[list[PdoEntry], list[PdoEntry]]:
        missing_entries: list[tuple[int, int]] = []
        seen_entries: set[tuple[int, int]] = set()
        missing_objects: list[int] = []
        seen_objects: set[int] = set()
        for entry in (*rx, *tx):
            if entry.pdo_index and not entry.pdo_name and entry.pdo_index not in seen_objects:
                seen_objects.add(entry.pdo_index)
                missing_objects.append(entry.pdo_index)
            if entry.index and (not entry.name or not entry.data_type):
                key = (entry.index, entry.subindex)
                if key not in seen_entries:
                    seen_entries.add(key)
                    missing_entries.append(key)
        if not missing_entries and not missing_objects:
            return rx, tx
        try:
            descriptions = self._submit(
                "read_coe_entry_descriptions",
                position,
                [{"index": index, "subindex": subindex} for index, subindex in missing_entries],
                missing_objects,
            )
        except (StaleMasterSession, TopologyChangedError):
            raise
        except Exception as exc:
            logger.debug("SDO info enrichment skipped for slave %s: %s", position, exc)
            return rx, tx
        entry_info: dict[tuple[int, int], tuple[str | None, str | None]] = {}
        for item in descriptions.get("entries", []):
            name = str(item.get("name") or "").strip() or None
            data_type = _coe_data_type_name(int(item.get("data_type") or 0))
            entry_info[(int(item["index"]), int(item["subindex"]))] = (name, data_type)
        object_names = {
            int(item["index"]): str(item["name"]).strip()
            for item in descriptions.get("objects", [])
            if str(item.get("name") or "").strip()
        }
        return (
            _apply_sdo_info_to_pdo_entries(rx, entry_info, object_names),
            _apply_sdo_info_to_pdo_entries(tx, entry_info, object_names),
        )

    def _enrich_pdo_mapping(
        self, position: int, rx: list[PdoEntry], tx: list[PdoEntry]
    ) -> tuple[list[PdoEntry], list[PdoEntry]]:
        # Priority: exact (Vendor+Product+Revision) ESI > slave SDO Info > revision-fallback ESI.
        device, exact = self._matching_esi_device_with_exact(position)
        if device is not None and exact:
            rx = _enrich_pdo_entries(rx, device.rx_pdos, device.objects)
            tx = _enrich_pdo_entries(tx, device.tx_pdos, device.objects)
            return self._enrich_pdo_from_sdo_info(position, rx, tx)
        rx, tx = self._enrich_pdo_from_sdo_info(position, rx, tx)
        if device is not None:
            rx = _enrich_pdo_entries(rx, device.rx_pdos, device.objects)
            tx = _enrich_pdo_entries(tx, device.tx_pdos, device.objects)
        return rx, tx

    def _read_device_type(self, position: int) -> int | None:
        try:
            data = self._submit("sdo_read", position, 0x1000, 0)
        except (StaleMasterSession, TopologyChangedError):
            raise
        except Exception as exc:
            logger.debug("Device type 0x1000:00 read skipped for slave %s: %s", position, exc)
            return None
        return int.from_bytes(data, "little") if data else None

    def _pdo_options(self, position: int) -> dict[str, Any]:
        slave = self._slave(position)
        if slave.state_error or slave.state not in (EtherCatState.PRE_OP, EtherCatState.SAFE_OP, EtherCatState.OP):
            raise PdoError(f"请先将从站 {position} 切换到 PREOP")
        return self._submit(read_options, position, *self._matching_esi_device_with_exact(position), timeout=30)

    def _write_assignment(self, position: int, index: int, values: list[int]) -> None:
        def write(sub: int, data: bytes) -> None:
            try:
                self._submit("sdo_write", position, index, sub, data, bind_write=True)
            except Exception as exc:
                if _pdo_interrupted(exc):
                    raise
                abort = _find_exception(exc, RustSdoAbort)
                reason = f"（{abort.desc}，0x{abort.abort_code:08X}）" if isinstance(abort, RustSdoAbort) else ""
                raise PdoError(f"写入 0x{index:04X}:{sub:02X} 失败{reason}") from exc

        write(0, b"\x00")
        for sub, value in enumerate(values, 1):
            write(sub, value.to_bytes(2, "little"))
        write(0, bytes([len(values)]))
        if self._submit(read_records, position, [index])[index] != values:
            raise PdoError(f"0x{index:04X} 的回读结果与写入值不一致")

    def _pdo_assign(self, params: dict[str, Any]) -> dict[str, Any]:
        position = int(params["position"])
        self._dispatch_serial("read_states", {})
        slave = self._slave(position)
        if (slave.raw_state or 0) & 0x10:
            raise PdoError(f"请先清除从站 {position} 的 AL 状态错误")
        original = slave.state
        options = self._pdo_options(position)
        changes = validate_changes(options, params)
        current = self._submit(read_records, position, ASSIGNMENT.values())
        for key, index in ASSIGNMENT.items():
            if current[index] != params[f"expected_{key}"] or current[index] != options[key]["assigned"]:
                raise PdoError("PDO 分配已变化，请重新读取")
        if not changes:
            return {"slaves": self.slaves}

        def request(state: EtherCatState) -> list[SlaveInfo]:
            return self._dispatch_serial("request_state", {**params, "position": position, "state": state})

        def finish() -> list[SlaveInfo]:
            if original is EtherCatState.PRE_OP:
                return self._dispatch_serial("read_states", {})
            return request(original)

        # The dictionary read can be lengthy. Do not resume a stale OP state.
        self._dispatch_serial("read_states", {})
        latest = self._slave(position)
        if latest.state != original or (latest.raw_state or 0) & 0x10:
            raise PdoError("从站状态已变化，请重新读取")
        self._submit(check_drive, position, options)
        if original is not EtherCatState.PRE_OP:
            request(EtherCatState.PRE_OP)
        touched = []
        try:
            for key, index in ASSIGNMENT.items():
                if index in changes:
                    # A lost response to the first write can already leave :00 cleared.
                    touched.append(index)
                    self._write_assignment(position, index, changes[index])
                    options[key]["assigned"] = changes[index]
            return {"slaves": finish()}
        except Exception as cause:
            if _pdo_interrupted(cause):
                self._publish_snapshot()
                raise
            reason = _user_error_message(cause, "COMMUNICATION", "pdo_assign", True)
            result = "unknown"
            try:
                self._dispatch_serial("read_states", {})
                now = self._slave(position)
                if now.state is not EtherCatState.PRE_OP or (now.raw_state or 0) & 0x10:
                    if now.state in (EtherCatState.SAFE_OP, EtherCatState.OP):
                        self._submit(check_drive, position, options)
                    request(EtherCatState.PRE_OP)
                for index in touched:
                    self._write_assignment(position, index, current[index])
                result = "restored"
                finish()
            except Exception as recovery:
                if _pdo_interrupted(recovery):
                    self._publish_snapshot()
                    raise
                if result == "restored":
                    reason += f"，从站未能回到 {original.label}"
                else:
                    reason += "，无法确认原分配"
                raise PdoError(reason, result) from recovery
            raise PdoError(reason, result) from cause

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
        position = int(raw_position) if raw_position is not None else None
        registry = self.profiles
        chip_model = self._register_profile(params, position, registry)
        definition_id = params.get("definition_id")
        if definition_id:
            counts = self._register_capabilities.get((self.session_id, position), (None, None)) if position is not None else (None, None)
            return registry.definition(chip_model, str(definition_id), *counts)
        # Compatibility for callers predating definition_id.  The UI always
        # sends it; this fallback is still profile- and esc-core-scoped.
        if position is not None and "address" in params:
            return registry.find(chip_model, "esc_core", int(params["address"]))
        return None

    def _register_profile(
        self, params: dict[str, Any], position: int | None, registry: ProfileRegistry | None = None
    ) -> str:
        """Return the user-selected documentation profile, falling back to detected hardware."""
        registry = registry or self.profiles
        requested = params.get("profile")
        if requested is None:
            return self._slave(position).chip_model if position is not None else "Generic ESC"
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
                    errors[key] = f"0x{address:04X} 读取失败（WKC={result.wkc}）"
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
                    errors[key] = f"0x{address:04X} 读取失败（WKC={result.wkc}）"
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

    def _accept_eeprom(self) -> None:
        with self._admission_lock:
            if not self._eeprom_exclusive:
                self.cancel.clear()

    def dispatch(
        self, method: str, params: dict[str, Any], *, deadline_at_ms: int | None = None,
        session_id: int | None = None, eeprom_received: bool = False,
    ) -> Any:
        spec = self.registry.require(method, params)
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
            self.shutdown()
            return {"stopped": True}
        admitted_session = self.session_id
        if session_id is not None and session_id != admitted_session:
            raise StaleMasterSession("从站列表已更新，请重新操作")
        # Direct callers bypass the desktop request queue.
        if method in CANCELLABLE_EEPROM_COMMANDS and not eeprom_received:
            self._accept_eeprom()
        exclusive_owner = method in {"eeprom_flash", "eeprom_restore"}
        with self._admission_lock:
            if method in {"disconnect", "scan", "auto_scan"}:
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
                if self._closing.is_set():
                    raise RuntimeError("软件正在退出")
                if ("position" in params or method == "set_curve") and admitted_session != self.session_id:
                    raise StaleMasterSession("从站列表已更新，请重新操作")
                if not exclusive_owner:
                    # Close the race where this request passed admission immediately
                    # before an EEPROM request reserved exclusivity.
                    with self._admission_lock:
                        if self._eeprom_exclusive:
                            raise EepromExclusiveError("EEPROM 正在烧录或恢复，其他硬件命令已被拒绝")
                if deadline_at_ms is not None and time.time_ns() // 1_000_000 >= deadline_at_ms:
                    raise TimeoutError("request expired while waiting in the hardware queue")
                self._active_hardware_session = admitted_session if spec.mutating else self.session_id
                if self._trace_operations is not None:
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

    def _require_rust_station_out_of_cycle(self, position: int, message: str = RUST_STOP_FOR_SAFE_OP) -> None:
        if position in self._cycle_positions:
            raise RuntimeError(message)

    def _stop_rust_cycle(
        self, timeout_us: int = MANUAL_STATE_REQUEST_TIMEOUT_US, *, deadline: float | None = None,
    ) -> list[SlaveInfo]:
        self._drain_rust_events()
        positions = sorted(self._cycle_positions)
        if not positions:
            return self.slaves
        failed: dict[int, Exception] = {}
        for index, target_position in enumerate(positions):
            self._drain_rust_events()
            if target_position not in self._cycle_positions:
                continue
            remaining = 60 if deadline is None else deadline - time.monotonic()
            budget = min(timeout_us, int(remaining * 1_000_000))
            if budget <= 0:
                logger.warning("Exit deadline reached before SAFEOP for slaves %s", positions[index:])
                return self.slaves
            try:
                slaves = list(self._submit(
                    "request_state", target_position, EtherCatState.SAFE_OP,
                    budget, timeout=remaining, fault_on_timeout=deadline is None,
                    cycle_period_ms=20, write_position=target_position,
                ))
            except StaleMasterSession:
                raise
            except TimeoutError:
                if deadline is not None:
                    logger.warning("SAFEOP not confirmed on exit for slaves %s", positions[index:])
                raise
            except Exception as exc:
                logger.warning("Stopping slave %d: %s", target_position, exc)
                failed[target_position] = exc
                continue
            self.master_state.states_updated(slaves)
        if failed:
            remaining = 15 if deadline is None else deadline - time.monotonic()
            if remaining <= 0:
                logger.warning("Exit deadline reached before forced stop for slaves %s", list(failed))
                return self.slaves
            slaves, unconfirmed, rejected = self._submit(
                "force_stop_cycle", failed, timeout_us, deadline, bind_write=True,
                timeout=remaining, fault_on_timeout=deadline is None,
            )
            self.master_state.states_updated(slaves)
        else:
            unconfirmed, rejected = [], {}
        self._cycle_positions.difference_update(positions)
        self._drain_rust_events()
        if not self._cycle_positions and self.master_state.snapshot().cycle_running:
            self.master_state.cycle_stopped(self.slaves)
        # Only a forced stop destroys the DC group along with the PDO cycle.
        if failed and not self._cycle_positions and self._last_dc_reference is not None:
            self._last_dc_reference = None
            # The page drops process data without a run id until it knows the cycle has stopped.
            self._publish_snapshot()
            snapshot = ProcessDataSnapshot(
                (), (), 0, 0, 0, 0, 0, 0, time.time(), dc_state=("off",) * len(self.slaves),
            )
            self.writer.event("process_data", snapshot, self.session_id)
        if unconfirmed or rejected:
            # The slave may already be in SAFEOP with its error bit set.
            reasons = [f"从站 {position} 切换到 SAFEOP 时报错（AL 状态码 0x{code:04X}）"
                       for position, code in rejected.items()]
            if unconfirmed:
                stations = "、".join(map(str, unconfirmed))
                reasons.append(f"未确认从站 {stations} 已切换到 SAFEOP，请检查连接")
            message = "周期通信已停止，" + "；".join(reasons)
            self.master_state.cycle_error(message)
            affected = sorted([*unconfirmed, *rejected])
            self.writer.event("cycle_fault", {"message": message, "positions": affected}, self.session_id)
        return self.slaves

    def _update_eeprom_info(self, position: int, **changes: Any) -> None:
        slaves = self.slaves
        if not 1 <= position <= len(slaves):
            return
        slaves[position - 1] = self._submit("update_eeprom_info", position, **changes)
        self.master_state.states_updated(slaves)
        self._publish_snapshot()

    def _invalidate_eeprom_info(self, position: int) -> None:
        self._update_eeprom_info(
            position, eeprom_written=False, eeprom_prefix=None, eeprom_prefix_error=None,
            sii_status="unknown", sii_error=None, eeprom_capacity=None, identity_valid=None,
            product_type=None, product_model=None,
        )

    def _after_programming(self, position: int, result: Any) -> None:
        if result.reset_sequence is None:
            if result.image_success:
                self._eeprom_mismatches.discard(position)
            else:
                self._eeprom_mismatches.add(position)
            prefix = result.readback_prefix
            self._update_eeprom_info(position, eeprom_written=result.words_written > 0,
                                     eeprom_prefix=prefix.hex(" ").upper() if len(prefix) == 16 else None,
                                     eeprom_prefix_error=None)
            return
        self._rescan_after_reset()

    def _rescan_after_reset(self) -> None:
        # The links behind the reset slave come back after about 2 s; the last slave answers when all are up.
        last = len(self.slaves)
        deadline = time.monotonic() + self.rediscovery_timeout_s
        while True:
            try:
                self._submit("register_read", last, 0x0130, 2, 2000)
                break
            except CommunicationError:
                if time.monotonic() >= deadline:
                    break
                time.sleep(self.rediscovery_poll_s)
        # Publish the new list once, so the page keeps its selected slave.
        slaves: list[Any] = []
        try:
            slaves = list(self._submit(lambda backend: backend.scan(), timeout=30))
        except Exception as exc:
            # The reset itself stands; the page asks for a manual scan.
            logger.warning("Scan after ESC reset failed: %s", exc)
        self.master_state.topology_changed(slaves, None if slaves else "ESC 已复位，需要重新扫描总线")
        self._session_changed()

    def _dispatch_serial(self, method: str, params: dict[str, Any]) -> Any:
        if method == "diagnostic_environment":
            return diagnostic_environment()
        if method == "diagnostic_export":
            return export_diagnostics(Path(params["directory"]), params["summary"], params["detail"])
        if method == "enumerate_adapters":
            return self._submit("enumerate_adapters")
        if method == "auto_scan":
            if self.connected or self.cycle_running:
                raise BridgePreconditionError("自动扫描前必须先断开当前网卡")
            self._last_scan = None
            preferred = str(params.get("preferred_adapter") or "")
            allow_isolation = bool(params.get("allow_isolation", False))
            try:
                result = self._auto_scan(preferred, allow_isolation)
            except BaseException as exc:
                if not self._worker_stalled:
                    self.master_state.connect_failed(str(exc))
                    self._session_changed()
                raise
            selected = str(result["selected_adapter"]) if result["connected"] else None
            self._isolated = result["isolated"]
            self.master_state.auto_scan_completed(selected, result["slaves"])
            self._session_changed()
            return result
        if method == "connect":
            if self.connected:
                raise BridgePreconditionError("网卡已连接，请先断开")
            self._last_scan = None
            adapter = str(params["adapter"])
            allow_isolation = bool(params.get("allow_isolation", False))
            try:
                if allow_isolation:
                    self._isolated = self._submit("connect", adapter, True, timeout=90)
                else:
                    self._submit("connect", adapter)
                    self._isolated = False
            except BaseException as exc:
                if not self._worker_stalled:
                    self.master_state.connect_failed(str(exc))
                    self._session_changed()
                raise
            self.master_state.connect_succeeded(adapter)
            self._session_changed()
            return {"connected": True, "isolated": self._isolated}
        if method == "disconnect":
            self._last_scan = None
            failure: BaseException | None = None
            result: Any = None
            if self._cycle_positions:
                try:
                    self._stop_rust_cycle()
                except Exception as exc:
                    if self._worker_stalled:
                        raise
                    failure = exc
            try:
                result = self._submit("disconnect", timeout=90 if self._isolated else 15)
            except BaseException as exc:
                failure = exc
            finally:
                if not self._worker_stalled:
                    self.master_state.disconnect_completed(str(failure) if failure is not None else None)
                    self._session_changed()
            if failure is not None:
                raise failure
            return {"connected": False, **(result if isinstance(result, dict) else {})}
        if method == "scan":
            if self._cycle_positions:
                raise RuntimeError("请先将处于 OP 的从站切换到 SAFEOP，再重新扫描。")
            if not self.connected:
                raise RuntimeError("网卡未连接，无法扫描从站")
            self._last_scan = None
            try:
                adapter = self.master_state.snapshot().adapter

                def on_discovered(discovered: list[Any]) -> None:
                    self.writer.event(
                        "scan_discovered",
                        {"adapter": adapter, "slaves": discovered},
                        self.session_id,
                    )

                slaves, link_up = self._submit(_scan_with_link, on_discovered, timeout=30)
                self._last_scan = None if slaves else {"link_up": link_up}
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
        if method == "sync_mapping":
            position = int(params["position"])
            self._slave(position)
            return self._submit(read_sync_mapping, position, timeout=30)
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
            if params.get("check_topology"):
                # State reads only visit known positions. Also check the live BRD count before continuing.
                self._submit(lambda backend: backend.check_write_topology(None) if isinstance(backend, EthercatBackend) else None)
            return slaves
        if method == "clear_error":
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
            if state not in (
                EtherCatState.INIT, EtherCatState.PRE_OP, EtherCatState.SAFE_OP, EtherCatState.OP,
            ):
                raise ValueError(state)
            cycle_period_ms = int(params.get("cycle_period_ms", 20))
            sync = params.get("sync")
            if sync is not None and (not isinstance(sync, dict) or any(
                not isinstance(config, dict) or config.get("mode") not in ("sm", "dc")
                for config in sync.values()
            )):
                raise ValueError("同步方式必须为 SM 同步或 DC 同步。")
            dc_positions = sorted(int(key) for key, config in (sync or {}).items() if config["mode"] == "dc")
            if position is not None:
                restricted_positions = [position] if position in dc_positions else []
            else:
                restricted_positions = dc_positions
            if restricted_positions and cycle_period_ms < 4:
                raise StateRequestDisplayError(
                    "；".join(_dc_period_message(target) for target in restricted_positions),
                    {"target": int(state), "positions": restricted_positions}, "failed",
                )
            if cycle_period_ms not in {2, 4, 10, 20, 50}:
                raise ValueError("cycle_period_ms must be one of 2, 4, 10, 20, or 50")
            if position is None and self.slaves:
                self._submit(lambda _backend: None, write_position=0)
                failures: list[StateRequestDisplayError] = []
                for slave in self.slaves:
                    try:
                        self._dispatch_serial(method, {**params, "position": slave.position})
                    except StateRequestDisplayError as exc:
                        failures.append(exc)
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
            starting_states = {slave.position: slave.state for slave in self.slaves
                               if not slave.state_error and slave.state is not EtherCatState.NONE}
            current: list[SlaveInfo] | None = None
            timeout_us = 8_000_000 if dc_positions else MANUAL_STATE_REQUEST_TIMEOUT_US
            if sync is not None and position is not None:
                key = str(position)
                sync = {key: sync[key]} if key in sync else None
            try:
                slaves = list(self._submit(
                    "request_state", position, state, timeout_us,
                    timeout=60, cycle_period_ms=cycle_period_ms,
                    write_position=write_position,
                    **({"sync": sync} if sync is not None else {}),
                ))
            except (StaleMasterSession, TopologyChangedError, RustNotSent):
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
                    details["layout_detail"] = getattr(rust_layout, "detail", None)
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
                rust_dc_sync = _find_exception(exc, RustDcSyncError)
                if rust_dc_sync is not None:
                    details["dc_detail"] = getattr(rust_dc_sync, "detail", None)
                    raise StateRequestDisplayError(str(rust_dc_sync), details, "failed") from exc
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
                    if current_label.startswith("未知状态") and raw_state is None:
                        return f"从站 {slave.position} 状态未确认"
                    if al_code and not (raw_state or 0) & 0x40:
                        name = al_status_info(al_code).name
                        if name == "未知 AL 状态码":
                            name = "未知状态码"
                        return f"{prefix}；当前为{state_separator}{current_label}；AL 状态码 0x{al_code:04X}（{name}）"
                    if current_label.startswith("未知状态"):
                        return f"从站 {slave.position} 状态未确认"
                    if timed_out:
                        return f"从站 {slave.position} 请求 {state.label} 超时，仍为 {current_label}"
                    if write_unconfirmed:
                        return f"{prefix}；无法确认请求结果"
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
        if method == "reconfig":
            position = int(params["position"])
            if position in self._cycle_positions:
                raise RuntimeError("请先将该从站切换到 SAFEOP，再切换 ESC 型号。")
            try:
                result = self._submit("reconfig_with_result", position, 2_000_000, write_position=position)
                succeeded = result.succeeded if isinstance(result, ReconfigResult) else bool(result)
                if not succeeded:
                    raise RuntimeError(f"从站 {position} {_OPERATION_LABELS[method]}失败")
                slaves = list(self._submit("read_states"))
                recovered = next((item for item in slaves if item.position == position), None)
                if recovered is None:
                    raise RuntimeError(f"从站 {position} {_OPERATION_LABELS[method]}返回成功，但状态复核时未发现该从站")
                raw = int(recovered.state) if recovered.raw_state is None else recovered.raw_state
                expected = result.target if isinstance(result, ReconfigResult) else EtherCatState.SAFE_OP
                if (expected is EtherCatState.NONE or recovered.state_error
                        or not al_state_reached(raw, expected)):
                    raise RuntimeError(
                        f"从站 {position} {_OPERATION_LABELS[method]}返回成功，但状态复核未通过："
                        f"{recovered.state.label}，AL 状态码 0x{int(recovered.al_status):04X}"
                    )
            except (StaleMasterSession, TopologyChangedError):
                raise
            except BaseException as exc:
                self.master_state.cycle_error(str(exc))
                self._drain_rust_events()
                self._publish_snapshot()
                if isinstance(exc, StateTransitionTimeoutError):
                    raise StateRequestDisplayError(f"从站 {position}：重新配置超时，从站未响应") from exc
                raise
            self.master_state.states_updated(slaves)
            self.write_plans.clear()
            self._drain_rust_events()
            self._publish_snapshot()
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
        if method == "sdo_read_batch":
            items = [
                {"index": int(item["index"]), "subindex": int(item["subindex"])}
                for item in params["items"]
            ]
            return {"values": self._submit("sdo_read_batch", int(params["position"]), items)}
        if method == "sdo_write":
            data = bytes.fromhex(str(params["data"]))
            position = int(params["position"])
            index = int(params["index"])
            subindex = int(params["subindex"])
            self._submit("sdo_write", position, index, subindex, data, bind_write=True)
            try:
                readback = self._submit("sdo_read", position, index, subindex)
            except Exception as exc:
                # The download was acknowledged before the separate upload failed.
                return {
                    "data": data, "verified": None, "readback": None,
                    "read_error": _user_error_message(exc, "COMMUNICATION", "sdo_read", False),
                    "read_detail": str(exc),
                }
            return {"data": data, "readback": readback, "verified": readback == data}
        if method == "coe_dictionary":
            position = int(params["position"])
            try:
                return {"source": "sdo_info", "objects": self._submit("read_coe_dictionary", position)}
            except RustCoeInfoUnavailable as exc:
                device = self._matching_esi_device(position)
                if device is None or not device.objects:
                    raise CoeDictionaryUnavailable("从站不支持 SDO 信息，且未找到匹配的 ESI 文件") from exc
                return {"source": "esi", "objects": dictionary_from_esi(device.objects)}
        if method == "pdo_options":
            return self._pdo_options(int(params["position"]))
        if method == "pdo_assign":
            return self._audited(method, params, lambda: self._pdo_assign(params))
        if method == "pdo_mapping":
            position = int(params["position"])
            rx = self._submit("read_pdo_mapping", position, PdoDirection.RX)
            tx = self._submit("read_pdo_mapping", position, PdoDirection.TX)
            rx, tx = self._enrich_pdo_mapping(position, rx, tx)
            return {"rx": rx, "tx": tx, "device_type": self._read_device_type(position)}
        if method == "set_curve":
            return self._submit("set_curve", int(params["revision"]), params["variables"])
        if method == "export_curve":
            stem = datetime.now().strftime("BenchCAT-曲线-%Y%m%d-%H%M%S")
            for number in itertools.count():
                suffix = f"-{number}" if number else ""
                path = Path(params["directory"]) / f"{stem}{suffix}.csv"
                try:
                    with path.open("x", encoding="utf-8-sig", newline="") as stream:
                        stream.write(params["csv"])
                    return {"path": str(path)}
                except FileExistsError:
                    continue
        if method == "set_output":
            data = bytes.fromhex(str(params["data"]))
            self._submit("set_output", int(params["position"]), data, bind_write=True)
            return {"applied": True, "data": data}
        if method == "set_output_entry":
            value = params["value"]
            if not isinstance(value, str):
                raise ValueError("输出变量的值必须为无前缀的十六进制数字。")
            data = self._submit(
                "set_output_entry",
                int(params["position"]),
                int(params["bit_offset"]),
                int(params["bit_length"]),
                value,
                bind_write=True,
            )
            return {"applied": True, "data": data}
        if method == "stop_cycle":
            self._stop_rust_cycle()
            self._publish_snapshot()
            return {"running": False, "slaves": self.slaves}
        if method == "bus_topology":
            return self._submit("bus_topology", priority=Priority.WATCH)
        if method == "frame_stats":
            return self._submit("frame_stats", priority=Priority.WATCH)
        if method == "clear_frame_stats":
            return self._submit("clear_frame_stats")
        if method in {"bus_counters", "clear_counters"}:
            available = [slave.position for slave in self.slaves]
            positions = params.get("positions", available)
            if not isinstance(positions, list) or any(type(position) is not int for position in positions):
                raise ValueError("从站位置必须是整数列表")
            if method == "bus_counters":
                results = []
                for position in positions:
                    try:
                        result = self._submit(
                            lambda backend, target: RegisterService(backend).read_bus_counters(target),
                            position, priority=Priority.WATCH,
                        )
                    except Exception as exc:
                        result = {"position": position, "error": str(exc)}
                    results.append(result)
                return {"slaves": results}
            for position in positions:
                if position not in available:
                    raise ValueError(f"从站 {position} 不可用")
            cleared = []
            for position in dict.fromkeys(positions):
                self._submit(
                    lambda backend, target: RegisterService(backend).clear_bus_counters(target),
                    position, write_position=position,
                )
                cleared.append(position)
            return {"cleared": cleared}
        if method == "register_catalog":
            position = params.get("position")
            registry = self.profiles
            chip_model = self._register_profile(params, int(position) if position is not None else None, registry)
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
                raise ValueError("Register definition requires definition_id")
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
                raise RuntimeError("写入计划已失效，请重新读取后再写入")
            if stored.session_id != self.session_id:
                raise RuntimeError("写入计划已失效，请重新读取后再写入")
            if stored.slave_signature != self._slave_signature(stored.plan.position):
                raise RuntimeError("写入计划已失效，请重新读取后再写入")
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
            # A mismatch is returned, not raised: the page needs the value that was read back.
            failed = result.verified is False
            self.audit.record("register_write", details, outcome="failed" if failed else "succeeded",
                              error=result.conclusion if failed else None)
            return result
        if method == "register_reset":
            position = int(params["position"])
            registry = self.profiles
            profile_name = self._register_profile(params, position, registry)
            profile = registry.get(profile_name)
            if not profile.reset_supported:
                raise RuntimeError(f"{profile_name} 不支持软件复位 ESC")
            # A reset drops the links behind the slave, and the scan after it needs a stopped cycle.
            if self._cycle_positions:
                raise BridgePreconditionError("请先停止周期通信，再复位 ESC")
            try:
                result = self._audited(
                    "register_reset_ecat",
                    {"position": position, "address": "0x0040", "sequence": "52 45 53"},
                    lambda: self._submit(
                        lambda backend: ResetService(backend).reset_ecat(position), write_position=position,
                    ),
                )
            except BaseException:
                try:
                    slaves = list(self._submit("read_states"))
                except BaseException as exc:
                    self._record_state_read_failure(exc)
                else:
                    self.master_state.states_updated(slaves)
                raise
            else:
                self._rescan_after_reset()
            finally:
                self.write_plans.clear()
                self._drain_rust_events()
                self._publish_snapshot()
            return result
        if method == "eeprom_read":
            position = int(params["position"])
            self._require_rust_station_out_of_cycle(position)
            try:
                raw = self._submit(
                    lambda backend: EepromService(backend).read_full(
                        position, progress=self._progress, cancel=self.cancel.is_set,
                        capacity=int(params["capacity"]) if params.get("capacity") is not None else None,
                    ),
                    timeout=300,
                )
            except CommunicationError as exc:
                self._update_eeprom_info(position, eeprom_prefix=None, eeprom_prefix_error=str(exc))
                raise
            if len(raw) >= 16:
                self._update_eeprom_info(position, eeprom_prefix=raw[:16].hex(" ").upper(), eeprom_prefix_error=None)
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
                    # Count only the bytes both sides have; a short read never counts as equal.
                    compared = compare_images(target[:len(raw)], raw[:len(target)])
                    response["comparison"] = dataclasses.replace(
                        compared, equal=compared.equal and len(raw) >= len(target),
                        target_sha256=hashlib.sha256(target).hexdigest(),
                    )
            return response
        if method == "eeprom_capacity":
            position = int(params["position"])
            self._require_rust_station_out_of_cycle(position)
            size = self._submit(lambda backend: EepromService(backend).read_capacity(position))
            return {"size": size}
        if method == "eeprom_header":
            position = int(params["position"])
            self._require_rust_station_out_of_cycle(position)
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
            self._require_rust_station_out_of_cycle(position)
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
            directory = Path(params["directory"]) if params.get("directory") else None
            return self._list_esi_library(directory, refresh=bool(params.get("refresh")))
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
                self._esi_doc_cache.pop(Path(document.path).resolve(), None)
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
            raw = _read_bin(path)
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
                raise ValueError("请选择有效的设备型号")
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
            selected_position = int(params["position"]) if params.get("position") else None
            selected_slave = self._slave(selected_position) if selected_position is not None else None
            preservation = params.get("preserve_identity")
            if "preserve_identity" in params:
                if selected_position is None:
                    raise ValueError("请选择从站")
                self._require_rust_station_out_of_cycle(selected_position)
                if preservation is True:
                    raw = self._submit(
                        lambda backend: backend.eeprom_read_block(selected_position, 0, 32).data,
                    )
                    if len(raw) != 32:
                        raise CommunicationError("从站 EEPROM 读取不完整")
                    valid = raw[:16] not in (bytes(16), b"\xff" * 16) and crc8(raw[:14]) == raw[14]
                    preservation = {"preserved": valid}
                    if valid:
                        preservation.update(
                            station_alias=int.from_bytes(raw[8:10], "little"),
                            serial_number=int.from_bytes(raw[28:32], "little"),
                        )
                # A failed write may have overwritten the header. Reuse the first decision on retry.
                if not isinstance(preservation, dict) or not isinstance(preservation.get("preserved"), bool):
                    raise ValueError("站别名和序列号参数无效")
                if preservation["preserved"]:
                    config = bytearray(device.config_data.ljust(10, b"\x00"))
                    config[8:10] = int(preservation["station_alias"]).to_bytes(2, "little")
                    device = dataclasses.replace(
                        device, config_data=bytes(config), serial_number=int(preservation["serial_number"]),
                    )
            report: SiiGenerationReport = SiiGenerator().generate(device)
            target_id = uuid.uuid4().hex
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
                **({"preserve_identity": preservation} if preservation is not None else {}),
            }
        if method in {"eeprom_flash", "eeprom_restore"}:
            position = int(params["position"])
            slave = self._slave(position)
            if slave.state == EtherCatState.OP:
                raise BridgePreconditionError("从站处于 OP，请先切换到 SAFEOP")
            self._require_rust_station_out_of_cycle(position)
            # Reset invalidates the topology shared by all cyclic stations.
            if params.get("auto_reset") and self._cycle_positions:
                stations = "、".join(map(str, sorted(self._cycle_positions)))
                raise BridgePreconditionError(f"从站 {stations} 正在周期通信，请先停止周期通信，或关闭“烧录后复位 ESC”")
        if method == "eeprom_flash":
            target, device, target_session, target_position, _ = self._get_asset(self.targets, str(params["target_id"]))
            if target_session != self.session_id or target_position not in (None, position):
                raise RuntimeError("烧录失败：从站或连接已变化，请重试")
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
                        auto_reset=bool(params.get("auto_reset", False)),
                        progress=self._progress,
                        cancel=self.cancel.is_set,
                    ),
                    timeout=900, write_position=position,
                )
            except BaseException as exc:
                self.audit.record("eeprom_flash", details, outcome="failed", error=str(exc))
                if isinstance(exc, CommunicationError):
                    self._invalidate_eeprom_info(position)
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
            self._after_programming(position, result)
            return {"success": result.image_success, "result": result, "slaves": self.slaves}
        if method == "eeprom_restore":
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
                if isinstance(exc, CommunicationError):
                    self._invalidate_eeprom_info(position)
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
            self._after_programming(position, result)
            return {"success": result.image_success, "result": result, "slaves": self.slaves}
        raise ValueError(f"Unknown bridge method: {method}")

    def shutdown(self) -> None:
        deadline = time.monotonic() + 4
        with self._admission_lock:
            if self._closing.is_set():
                return
            self._closing.set()
            # Long reads give up now, so slaves in OP still reach SAFEOP in time.
            self.cancel.set()
            for job in self._register_jobs.values():
                job.set()
        # An in-flight OP request can still add members while we wait.
        if self._command_lock.acquire(timeout=min(2, max(0, deadline - time.monotonic()))):
            try:
                if not self._worker_stalled:
                    self._stop_rust_cycle(EXIT_STATE_REQUEST_TIMEOUT_US, deadline=deadline)
            except Exception as exc:
                logger.warning("Stopping the cycle on exit failed: %s", exc)
            finally:
                self._command_lock.release()
        else:
            logger.warning("Timed out waiting for the active command, skipping SAFEOP on exit")
        self._stopped.set()
        self._events_ready.set()
        with self._worker_lock:
            if not self.worker.shutdown(timeout=max(0, deadline - time.monotonic())):
                logger.warning("Worker did not finish before the exit deadline")
        self._idle_monitor.join(timeout=max(0, deadline - time.monotonic()))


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
            spec = runtime.registry.require(method, request.get("params"))
            if int(request.get("protocol", 0)) != runtime.registry.protocol_version:
                raise ValueError("bridge protocol version mismatch")
            request_session = request.get("session_id")
            result = runtime.dispatch(
                method,
                dict(request.get("params") or {}),
                eeprom_received=request.get("_eeprom_received", False),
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
            if mode == "rb" and os.name == "nt":
                return WindowsPipeReader(path)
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
    writer = JsonWriter(
        response_stream, registry.max_frame_bytes,
        on_failure=request_stream.stop if isinstance(request_stream, WindowsPipeReader) else None,
    )
    runtime = BridgeRuntime(writer, audit_path=default_audit_path(), library_index_path=default_library_index_path())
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
        {"protocol_version": registry.protocol_version},
    )
    try:
        while True:
            try:
                request = reader.read(request_stream)
            except TruncatedFrameError as exc:
                writer.event("protocol_error", str(exc))
                break
            except (FrameError, json.JSONDecodeError, UnicodeDecodeError) as exc:
                writer.event("protocol_error", str(exc))
                continue
            except EOFError:
                break
            method = str(request.get("method") or "")
            try:
                spec = registry.require(method, request.get("params"))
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
            # Cancellation can arrive before a hardware pool thread is available.
            if method in CANCELLABLE_EEPROM_COMMANDS:
                runtime._accept_eeprom()
                request["_eeprom_received"] = True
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
