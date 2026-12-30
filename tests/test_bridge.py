from __future__ import annotations

import io
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from typing import Any

import pytest

from ethercat_debug_tool import bridge
from ethercat_debug_tool.backends.base import CommunicationError
from ethercat_debug_tool.backends.ethercat_backend import (
    AlControlWriteError,
    EthercatBackend,
    ReconfigResult,
    StateReadFailure,
    StateRegisterReadError,
    StateRequestFailure,
    StateTransitionTimeoutError,
    TopologyChangedError,
    _StateRequest,
)
from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.backends.passive_discovery import PassiveDiscoveryError
from ethercat_debug_tool.backends.rust_bus import (
    RustAlError,
    RustBusTransport,
    RustIsolationError,
    RustLayoutError,
    RustNotSent,
    RustSdoAbort,
    RustTransitionTimeout,
    RustUnconfirmed,
    RustUnsupportedLayoutError,
)
from ethercat_debug_tool.bridge import (
    BridgeRuntime,
    EepromExclusiveError,
    StateRequestDisplayError,
    _handle_request,
    _json_value,
    _structured_error,
)
from ethercat_debug_tool.command_registry import load_command_registry
from ethercat_debug_tool.framing import FrameError, read_frame, write_frame
from ethercat_debug_tool.infrastructure.audit import AuditLogger
from ethercat_debug_tool.models import (
    AdapterInfo,
    EtherCatState,
    ProcessDataSnapshot,
    SlaveIdentity,
    SlaveInfo,
)
from ethercat_debug_tool.services.register_service import ResetService
from ethercat_debug_tool.worker.ethercat_worker import WorkerEvent


class RecordingWriter:
    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []
        self.event_sessions: list[int | None] = []
        self.messages: list[dict[str, Any]] = []

    def event(self, kind: str, payload: Any, session_id: int | None = None) -> None:
        self.events.append((kind, payload))
        self.event_sessions.append(session_id)

    def send(self, message: dict[str, Any]) -> None:
        self.messages.append(_json_value(message))


class MultiAdapterBackend:
    scan_link_up = True

    def __init__(self, slave_adapter: str | None) -> None:
        self.connected = False
        self.current = ""
        self.slave_adapter = slave_adapter
        self.calls: list[str] = []

    def enumerate_adapters(self) -> list[AdapterInfo]:
        return [
            AdapterInfo("adapter-a", "Adapter A", True),
            AdapterInfo("adapter-b", "Realtek PCIe GbE Family Controller", False),
            AdapterInfo("adapter-c", "Adapter C", True),
        ]

    def probe_adapter(self, adapter: str) -> tuple[int, bool]:
        self.calls.append(f"probe:{adapter}")
        return (2, True) if adapter == self.slave_adapter else (0, False)

    def connect(self, adapter: str) -> None:
        self.calls.append(f"connect:{adapter}")
        self.current = adapter
        self.connected = True

    def scan(self, on_discovered=None) -> list[str]:
        self.calls.append(f"scan:{self.current}")
        slaves = ["slave"] if self.current == self.slave_adapter else []
        if slaves and on_discovered is not None:
            on_discovered(slaves)
        return slaves

    def disconnect(self) -> None:
        self.calls.append(f"disconnect:{self.current}")
        self.connected = False
        self.current = ""


@pytest.mark.parametrize("preferred", ["", "missing", "adapter-b"])
def test_auto_scan_only_probes_other_physical_adapters(tmp_path, preferred) -> None:
    backend = MultiAdapterBackend("adapter-c")
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=lambda: backend,
                            audit_path=tmp_path / "audit.jsonl")
    try:
        result = runtime.dispatch("auto_scan", {"preferred_adapter": preferred, "allow_isolation": True})
        assert not result["connected"] and not backend.connected
        assert not result["slaves"] and not result["isolated"]
        assert result["selected_adapter"] == ("adapter-b" if preferred == "adapter-b" else "adapter-a")
        assert len(result["adapters"]) == 3
        assert [item["slave_count"] for item in result["attempts"] if item["probe_only"]] == [0, 2]
        assert result["attempts"][-2]["link_up"] is False
        assert all(item["elapsed_ms"] >= 0 for item in result["attempts"])
        expected = ["connect:adapter-b", "scan:adapter-b", "disconnect:adapter-b"] if preferred == "adapter-b" else []
        assert backend.calls == [*expected, "probe:adapter-a", "probe:adapter-c"]
    finally:
        runtime.shutdown()


def test_isolation_error_keeps_reason_and_adapter() -> None:
    exc = RustIsolationError("网卡被其他 BenchCAT 占用")
    exc.adapter_label = "Adapter A"
    error = _structured_error(exc, request_id=1, method="auto_scan", spec=None, session_id=1)
    assert error["code"] == "ISOLATION_FAILED"
    assert error["adapter_label"] == "Adapter A"
    assert error["user_message"] == "隔离网卡失败（网卡被其他 BenchCAT 占用）"


def test_auto_scan_isolates_only_after_authorized_probe_finds_slaves(tmp_path) -> None:
    class AuthorizedBackend(MultiAdapterBackend):
        def isolation_authorized(self) -> bool:
            return True

        def connect(self, adapter: str, allow_isolation: bool = False) -> bool:
            self.calls.append(f"connect:{adapter}:{allow_isolation}")
            self.current = adapter
            self.connected = True
            return allow_isolation

        def disconnect(self) -> None:
            self.calls.append(f"disconnect:{self.current}")
            self.connected = False
            self.current = ""

    backend = AuthorizedBackend("adapter-a")
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=lambda: backend,
                            audit_path=tmp_path / "audit.jsonl")
    try:
        result = runtime._auto_scan("adapter-a", allow_isolation=True)
        assert result["connected"] is True
        assert result["isolated"] is True
        assert backend.calls == [
            "connect:adapter-a:False", "scan:adapter-a", "disconnect:adapter-a",
            "connect:adapter-a:True", "scan:adapter-a",
        ]
    finally:
        runtime.shutdown()


def test_auto_scan_records_adapter_timeout_before_faulting_worker(monkeypatch, tmp_path) -> None:
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")

    def submit(operation, *args, **kwargs):
        if operation == "enumerate_adapters":
            return [AdapterInfo("ethernet", "Realtek PCIe GbE Family Controller")]
        raise TimeoutError("simulated native timeout")

    monkeypatch.setattr(runtime, "_submit", submit)
    try:
        with pytest.raises(TimeoutError, match="Realtek PCIe GbE Family Controller"):
            runtime.dispatch("auto_scan", {"preferred_adapter": "ethernet"})
        timeout_events = [payload for kind, payload in writer.events if kind == "auto_scan_attempt"]
        assert timeout_events[-1]["adapter"] == "ethernet"
        assert timeout_events[-1]["timed_out"] is True
        assert timeout_events[-1]["state"] == "timed_out"
    finally:
        runtime.shutdown()


def test_bridge_mock_core_commands(tmp_path) -> None:
    writer = RecordingWriter()
    audit_path = tmp_path / "audit.jsonl"
    runtime = BridgeRuntime(writer, backend_factory=MockBackend, audit_path=audit_path)  # type: ignore[arg-type]
    try:
        automatic = runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        assert automatic["adapters"][0].name == "demo0"
        assert automatic["selected_adapter"] == "demo0"
        assert automatic["connected"] is True
        slaves = automatic["slaves"]
        assert len(slaves) == 3
        discovered = [payload for kind, payload in writer.events if kind == "scan_discovered"]
        assert discovered[-1]["adapter"] == "demo0"
        assert len(discovered[-1]["slaves"]) == 3
        assert runtime.dispatch("status", {})["connected"] is True

        sdo = runtime.dispatch("sdo_read", {"position": 1, "index": 0x1000, "subindex": 0})
        assert sdo["data"] == bytes.fromhex("92 01 02 00")

        register = runtime.dispatch("register_read", {"position": 1, "address": 0x0130, "size": 2})
        assert register.data == bytes.fromhex("01 00")

        prepared = runtime.dispatch(
            "register_prepare_write",
            {
                "position": 1,
                "address": 0x0010,
                "data": "34 12",
                "semantics": "RW",
                "known_register": True,
            },
        )
        assert "expires_in_seconds" not in prepared
        written = runtime.dispatch("register_execute_write", {"plan_id": prepared["plan_id"]})
        assert written.verified is True
        with pytest.raises(ValueError, match="exactly 4 bytes"):
            runtime.dispatch(
                "register_prepare_write",
                {
                    "position": 1,
                    "address": 0x0100,
                    "data": "12",
                    "semantics": "RW",
                    "known_register": True,
                },
            )

        with pytest.raises(ValueError, match="exactly 2 bytes"):
            runtime.dispatch(
                "register_prepare_write",
                {
                    "position": 1,
                    "address": 0x0200,
                    "size": 2,
                    "data": "12",
                    "semantics": "RW",
                    "known_register": False,
                },
            )

        assert runtime.dispatch("eeprom_capacity", {"position": 1}) == {"size": 2048}

        backup = runtime.dispatch("eeprom_backup", {"position": 1, "directory": str(tmp_path)})
        assert backup.binary_path.suffix == ".bin"
        assert backup.binary_path.exists()
        assert list(tmp_path.glob("*.json")) == []

        serializable = _json_value(runtime.dispatch("status", {}))
        assert serializable["slaves"][0]["state"] == 1
        audit = [json.loads(line) for line in audit_path.read_text(encoding="utf-8").splitlines()]
        assert audit[-1]["level"] == "AUDIT"
        assert audit[-1]["action"] == "register_write"
        assert audit[-1]["outcome"] == "succeeded"
    finally:
        runtime.shutdown()


def test_command_response_atomically_carries_new_session_and_snapshot(tmp_path) -> None:
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    protocol = load_command_registry().protocol_version
    try:
        assert protocol == 4
        _handle_request(runtime, writer, {"protocol": 3, "id": 0, "method": "status"})
        assert writer.messages[-1]["ok"] is False

        _handle_request(
            runtime,
            writer,  # type: ignore[arg-type]
            {
                "protocol": protocol,
                "id": 1,
                "method": "connect",
                "params": {"adapter": "demo0"},
                "session_id": 0,
            },
        )
        connected = writer.messages[-1]
        assert connected["ok"] is True
        assert connected["session_id"] == 1
        assert connected["snapshot"]["session_id"] == 1
        assert connected["snapshot"]["phase"] == "adapter_open"

        _handle_request(
            runtime,
            writer,  # type: ignore[arg-type]
            {"protocol": protocol, "id": 2, "method": "scan", "params": {}, "session_id": 1},
        )
        scanned = writer.messages[-1]
        assert scanned["ok"] is True
        assert scanned["session_id"] == 2
        assert scanned["snapshot"]["phase"] == "bus_scanned"
        assert len(scanned["snapshot"]["slaves"]) == 3

        _handle_request(
            runtime,
            writer,  # type: ignore[arg-type]
            {"protocol": protocol, "id": 3, "method": "read_states", "params": {}, "session_id": 1},
        )
        stale = writer.messages[-1]
        assert stale["ok"] is False
        assert stale["error"]["code"] == "SESSION_CHANGED"
        assert stale["error"]["snapshot"]["session_id"] == 2
    finally:
        runtime.shutdown()


def test_disconnect_failure_still_converges_to_disconnected_snapshot(tmp_path) -> None:
    runtime = BridgeRuntime(
        RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl"
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("connect", {"adapter": "demo0"})
        backend = runtime.worker._backend
        assert backend is not None
        original_disconnect = backend.disconnect

        def broken_disconnect() -> None:
            original_disconnect()
            raise RuntimeError("close failed")

        backend.disconnect = broken_disconnect  # type: ignore[method-assign]
        with pytest.raises(RuntimeError, match="close failed"):
            runtime.dispatch("disconnect", {})

        snapshot = runtime.snapshot()
        assert snapshot["phase"] == "disconnected"
        assert snapshot["connected"] is False
        assert snapshot["slaves"] == []
        assert snapshot["last_error"] == "close failed"
    finally:
        runtime.shutdown()


def test_failed_rescan_invalidates_old_slave_snapshot(tmp_path) -> None:
    runtime = BridgeRuntime(
        RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl"
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("connect", {"adapter": "demo0"})
        runtime.dispatch("scan", {})
        previous_session = runtime.session_id
        backend = runtime.worker._backend
        assert backend is not None

        def failed_scan(_on_discovered=None) -> list[Any]:
            raise RuntimeError("link lost")

        backend.scan = failed_scan  # type: ignore[method-assign]
        with pytest.raises(RuntimeError, match="link lost"):
            runtime.dispatch("scan", {})

        snapshot = runtime.snapshot()
        assert snapshot["phase"] == "adapter_open"
        assert snapshot["connected"] is True
        assert snapshot["slaves"] == []
        assert snapshot["session_id"] == previous_session + 1
    finally:
        runtime.shutdown()


def test_worker_event_from_expired_session_is_not_forwarded_or_applied(tmp_path) -> None:
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("connect", {"adapter": "demo0"})
        stale_session = runtime.session_id
        runtime.dispatch("scan", {})
        writer.events.clear()
        writer.event_sessions.clear()

        runtime.worker._publish_event(WorkerEvent("slaves_changed", (), stale_session))
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline and runtime.worker._events.qsize():
            time.sleep(0.01)

        snapshot = runtime.snapshot()
        assert snapshot["phase"] == "bus_scanned"
        assert len(snapshot["slaves"]) == 3
        assert not any(kind == "slaves_changed" for kind, _payload in writer.events)
    finally:
        runtime.shutdown()


def test_bridge_events_wake_for_rust_burst_and_stop_when_idle(monkeypatch) -> None:
    seen = []
    delivered = threading.Event()

    class EventWriter(RecordingWriter):
        def event(self, kind, payload, session_id=None):
            if kind == "test_event":
                seen.append(payload)
                if payload == 100:
                    delivered.set()

    monkeypatch.setattr(RustBusTransport, "open", lambda self: None)
    runtime = BridgeRuntime(EventWriter())
    try:
        runtime.worker.submit("connect", "mock-adapter").result(timeout=1)
        backend = runtime.worker._backend
        assert isinstance(backend, EthercatBackend)
        channel = backend._passive
        assert isinstance(channel, RustBusTransport)
        with channel._lock:
            for index in range(101):
                channel._record_event({"event": "test_event", "data": index})
        assert delivered.wait(1)
        assert seen == list(range(101))
    finally:
        runtime.shutdown()
    runtime._events.join(1)
    assert not runtime._events.is_alive()
    assert not runtime.worker.is_alive


def test_exception_event_payload_is_json_serializable() -> None:
    assert json.dumps(_json_value({"error": RuntimeError("link failed")})) == '{"error": "link failed"}'


def test_register_write_plan_is_invalidated_by_rescan(tmp_path) -> None:
    runtime = BridgeRuntime(
        RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl"
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        prepared = runtime.dispatch(
            "register_prepare_write",
            {
                "position": 1,
                "address": 0x0010,
                "data": "34 12",
                "semantics": "RW",
                "known_register": True,
            },
        )
        runtime.dispatch("scan", {})

        with pytest.raises(RuntimeError, match="写入计划已失效"):
            runtime.dispatch("register_execute_write", {"plan_id": prepared["plan_id"]})
    finally:
        runtime.shutdown()


def test_audit_log_rotates_without_losing_new_record(tmp_path) -> None:
    path = tmp_path / "audit.jsonl"
    logger = AuditLogger(path, max_bytes=1, backups=2)

    logger.record("first", {"value": 1}, outcome="succeeded")
    logger.record("second", {"value": 2}, outcome="succeeded")

    assert json.loads(path.read_text(encoding="utf-8"))["action"] == "second"
    assert json.loads((tmp_path / "audit.jsonl.1").read_text(encoding="utf-8"))["action"] == "first"


def test_running_worker_timeout_marks_bridge_stalled_and_fails_fast(tmp_path) -> None:
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")  # type: ignore[arg-type]
    started = threading.Event()
    release = threading.Event()

    def blocked(_backend: object) -> None:
        started.set()
        release.wait(1)

    try:
        with pytest.raises(TimeoutError, match="通信服务操作超时"):
            runtime._submit(blocked, timeout=0.01)
        assert started.is_set()

        before = time.perf_counter()
        with pytest.raises(RuntimeError, match="通信服务超时无响应"):
            runtime._submit("read_states", timeout=1)
        assert time.perf_counter() - before < 0.1
    finally:
        release.set()
        runtime.shutdown()


def test_framed_protocol_survives_profile_payloads() -> None:
    registry = load_command_registry()
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, backend_factory=MockBackend)  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        profiles = ("ET1100", "LAN9252", "LAN9253")
        for profile in profiles:
            catalog = runtime.dispatch("register_catalog", {"position": 1, "profile": profile})
            assert {item["source_chip"] for item in catalog} == {profile}
            assert len({item["definition_id"] for item in catalog}) == len(catalog)
            response = {"type": "response", "result": catalog}
            stream = io.BytesIO()
            write_frame(stream, response, registry.max_frame_bytes)
            stream.seek(0)
            assert read_frame(stream, registry.max_frame_bytes) == response
        for index in range(100):
            profile = profiles[index % len(profiles)]
            assert runtime.dispatch("register_catalog", {"position": 1, "profile": profile})
    finally:
        runtime.shutdown()


def test_framed_protocol_rejects_oversized_input() -> None:
    stream = io.BytesIO((1025).to_bytes(4, "little"))
    with pytest.raises(FrameError, match="too large"):
        read_frame(stream, 1024)


def test_mutating_transport_failure_has_unknown_result() -> None:
    spec = load_command_registry().require("eeprom_flash")
    error = _structured_error(
        RuntimeError("native call lost"), request_id=7, method=spec.name, spec=spec, session_id=4
    )
    assert error["operation_result"] == "unknown"
    assert error["request_id"] == 7
    assert error["message"] == "native call lost"
    assert "native call lost" not in error["user_message"]
    assert "BenchCAT" not in error["user_message"]


def test_eeprom_exclusive_error_is_busy_and_not_unknown() -> None:
    spec = load_command_registry().require("register_read")
    error = _structured_error(
        EepromExclusiveError("EEPROM 正在烧录"),
        request_id=8,
        method=spec.name,
        spec=spec,
        session_id=4,
    )
    assert error["code"] == "EEPROM_BUSY"
    assert error["category"] == "busy"
    assert error["operation_result"] == "failed"


def test_metadata_lane_remains_available_during_native_stall() -> None:
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, backend_factory=MockBackend)  # type: ignore[arg-type]
    started = threading.Event()
    release = threading.Event()

    def blocked(_backend: object) -> None:
        started.set()
        release.wait(1)

    hardware = threading.Thread(target=lambda: runtime._submit(blocked, timeout=1), daemon=True)
    hardware.start()
    try:
        assert started.wait(1)
        before = time.perf_counter()
        catalog = runtime.dispatch("register_catalog", {"position": 1, "profile": "ET1100"})
        assert time.perf_counter() - before < 0.25
        assert any(
            item["address_space"] == "esc_core" and item["address"] == 0x0E00
            and item["name"] == "Power-on values ET1100"
            for item in catalog
        )
    finally:
        release.set()
        hardware.join(timeout=1)
        runtime.shutdown()


def test_eeprom_exclusive_rejects_other_hardware_without_waiting(monkeypatch) -> None:
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)  # type: ignore[arg-type]
    started = threading.Event()
    release = threading.Event()

    def blocked_dispatch(method: str, _params: dict[str, Any]) -> dict[str, bool]:
        assert method == "eeprom_flash"
        started.set()
        release.wait(1)
        return {"success": True}

    monkeypatch.setattr(runtime, "_dispatch_serial", blocked_dispatch)
    flash = threading.Thread(target=lambda: runtime.dispatch("eeprom_flash", {}), daemon=True)
    flash.start()
    try:
        assert started.wait(1)
        before = time.perf_counter()
        with pytest.raises(EepromExclusiveError, match="EEPROM 正在"):
            runtime.dispatch("register_read", {"position": 1, "address": 0, "size": 1})
        assert time.perf_counter() - before < 0.25
    finally:
        release.set()
        flash.join(timeout=1)
        runtime.shutdown()


@pytest.mark.parametrize("method", ["eeprom_flash", "eeprom_restore", "eeprom_read", "eeprom_backup"])
def test_queued_eeprom_cancel_survives_command_lock(method, tmp_path, monkeypatch):
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    queued = threading.Event()
    lock = runtime._command_lock
    writes = []

    class QueueLock:
        acquire = lock.acquire
        release = lock.release

        def __enter__(self):
            queued.set()
            lock.acquire()

        def __exit__(self, *_args):
            lock.release()

    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        source = tmp_path / "image.bin"
        source.write_bytes(b"\xaa\x55")
        target = runtime.dispatch("eeprom_bin_load", {"path": str(source), "position": 1})
        monkeypatch.setattr(runtime, "_command_lock", QueueLock())
        monkeypatch.setattr(MockBackend, "eeprom_write", lambda *args: writes.append(args))
        request = {"id": 1, "protocol": runtime.registry.protocol_version, "method": method,
                   "params": {"position": 1, "target_id": target["target_id"], "path": str(source),
                              "directory": str(tmp_path), "capacity": 2}}
        # Desktop requests can wait in the hardware pool before dispatch starts.
        runtime._accept_eeprom()
        runtime.dispatch("cancel", {})
        _handle_request(runtime, writer, {**request, "_eeprom_received": True})
        assert writer.messages[-1]["error"]["code"] == "CANCELLED"
        queued.clear()
        with lock:
            task = threading.Thread(target=_handle_request, args=(runtime, writer, request), daemon=True)
            task.start()
            assert queued.wait(1)
            assert runtime.dispatch("cancel", {}) == {"cancelled": True}
        task.join(timeout=1)
        assert not task.is_alive()
        assert not writes
        assert writer.messages[-1]["error"]["code"] == "CANCELLED"
        assert writer.messages[-1]["error"]["user_message"] == "操作已取消"
        assert runtime.dispatch("eeprom_read", {"position": 1, "capacity": 2})["size"] == 2
    finally:
        runtime.shutdown()


def test_expired_hardware_request_never_reaches_worker() -> None:
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)  # type: ignore[arg-type]
    try:
        with pytest.raises(TimeoutError, match="expired before execution"):
            runtime.dispatch("enumerate_adapters", {}, deadline_at_ms=0)
        assert runtime.worker.queue_depth == 0
    finally:
        runtime.shutdown()


def test_esi_full_flash_flow_uses_scan_init_and_config_override(tmp_path, workspace) -> None:
    writer = RecordingWriter()
    audit_path = tmp_path / "audit.jsonl"
    runtime = BridgeRuntime(
        writer,
        backend_factory=MockBackend,
        audit_path=audit_path,
        rediscovery_timeout_s=0,
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        assert runtime.dispatch("status", {})["slaves"][0].state is EtherCatState.INIT

        source = workspace / "ESI示例" / "SlaveCTT_900e80.xml"
        source_before = source.read_bytes()
        loaded = runtime.dispatch(
            "esi_load", {"path": str(source)}
        )
        original_config = loaded["devices"][0].config_data
        override_config = "8D 0E 03 44 0A 00 00 00 00 00"
        target = runtime.dispatch(
            "sii_generate",
            {"document_id": loaded["document_id"], "ordinal": 0, "config_data": override_config},
        )
        assert target["size"] == 2048
        assert target["original_config_data"] == original_config
        assert target["effective_config_data"] == bytes.fromhex(override_config)
        assert target["device"].config_data == bytes.fromhex(override_config)
        assert source.read_bytes() == source_before
        assert target["layout"][0]["name"] == "Fixed SII area"
        assert target["layout"][-1]["kind"] == 0xFFFF
        assert runtime.dispatch("eeprom_capacity", {"position": 1}) == {"size": 2048}
        header = runtime.dispatch("eeprom_header", {"position": 1})
        assert len(header["header"]) == 16
        assert len(header["config_data"]) == 14
        assert header["size"] == 2048

        result = runtime.dispatch(
            "eeprom_flash",
            {"position": 1, "target_id": target["target_id"], "auto_reset": True},
        )
        assert result["success"] is True
        flash = result["result"]
        assert flash.comparison.equal and flash.sii_valid
        assert flash.reset_sequence == (True, True, True)
        assert flash.rediscovered is True and flash.reload_verified is True

        with pytest.raises(RuntimeError, match="从站或连接已变化"):
            runtime.dispatch("eeprom_flash", {"position": 1, "target_id": target["target_id"]})
        runtime.dispatch("scan", {})
        target = runtime.dispatch(
            "sii_generate",
            {"document_id": loaded["document_id"], "ordinal": 0, "config_data": override_config, "position": 1},
        )
        repeated = runtime.dispatch(
            "eeprom_flash",
            {"position": 1, "target_id": target["target_id"], "auto_reset": True},
        )
        assert repeated["success"] is True
        assert repeated["result"].words_written == target["size"] // 2
        assert repeated["result"].reset_sequence == (True, True, True)
        assert repeated["result"].reload_verified is True

        read = runtime.dispatch("eeprom_read", {"position": 1, "target_id": target["target_id"]})
        assert read["sii_valid"] is True
        assert read["comparison"].equal is True
        assert read["identity"]["vendor_id"] == loaded["vendor_id"]
        audit = [json.loads(line) for line in audit_path.read_text(encoding="utf-8").splitlines()]
        assert audit[-1]["action"] == "eeprom_flash"
        assert audit[-1]["outcome"] == "succeeded"
        assert audit[-1]["details"]["vendor_id"] == loaded["vendor_id"]
        assert audit[-2]["details"]["auto_init"] is False
        assert audit[-1]["details"]["auto_init"] is False
    finally:
        runtime.shutdown()


# A partial override must retain the extended XML configuration and leave the source intact.
def test_sii_generate_preserves_extended_config_after_short_edit(tmp_path, workspace) -> None:
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        source = workspace / "ESI示例" / "SlaveCTT_900e80.xml"
        loaded = runtime.dispatch("esi_load", {"path": str(source)})
        document = runtime.documents[loaded["document_id"]]
        original = bytes.fromhex("890E80CC88130000000000800000")
        runtime.documents[loaded["document_id"]] = replace(
            document, devices=(replace(document.devices[0], config_data=original), *document.devices[1:]),
        )
        override = bytes.fromhex("8D0E80CC881300000000")
        target = runtime.dispatch(
            "sii_generate",
            {"document_id": loaded["document_id"], "ordinal": 0, "config_data": override.hex()},
        )
        assert target["original_config_data"] == original
        assert target["effective_config_data"] == override + original[10:]
        assert runtime.targets[target["target_id"]][0][:14] == override + original[10:]
        assert runtime.documents[loaded["document_id"]].devices[0].config_data == original
    finally:
        runtime.shutdown()


def test_sii_generate_batch_preserves_each_original_identity_and_reuses_it_on_retry(tmp_path, workspace):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        loaded = runtime.dispatch("esi_load", {"path": str(workspace / "ESI示例" / "SlaveCTT_900e80.xml")})
        params = {"document_id": loaded["document_id"], "ordinal": 0}
        assert runtime.registry.require("sii_generate", params).lane == "metadata"
        assert runtime.registry.require("sii_generate", {**params, "preserve_identity": True}).lane == "hardware"
        device = runtime.documents[loaded["document_id"]].devices[0]
        original = bridge.SiiGenerator().generate(device).image

        def generate(position, **options):
            result = runtime.dispatch("sii_generate", {**params, "position": position, **options})
            return result, runtime.targets[result["target_id"]][0]

        for position, alias, serial in [(1, 11, 0x10203040), (2, 0x1234, 0xF1234567)]:
            def prepare(backend, position=position, alias=alias, serial=serial):
                raw = backend._eeprom[position - 1]
                raw[8:10] = alias.to_bytes(2, "little")
                raw[14] = bridge.crc8(raw[:14])
                raw[28:32] = serial.to_bytes(4, "little")

            runtime._submit(prepare)
            target, data = generate(position, preserve_identity=True)
            saved = target["preserve_identity"]
            assert saved == {"preserved": True, "station_alias": alias, "serial_number": serial}
            assert data[8:10] == alias.to_bytes(2, "little")
            assert data[14] == bridge.crc8(data[:14])
            assert data[28:32] == serial.to_bytes(4, "little")
            plain, plain_data = generate(position)
            assert "preserve_identity" not in plain and plain_data == original

            runtime._submit(lambda backend, p=position: backend._eeprom[p - 1].__setitem__(slice(0, 16), b"\xff" * 16))
            assert generate(position, preserve_identity=saved)[1] == data
            blank, blank_data = generate(position, preserve_identity=True)
            assert blank["preserve_identity"] == {"preserved": False} and blank_data == original
            runtime._submit(prepare)
            assert generate(position, preserve_identity=blank["preserve_identity"])[1] == original

        def damage_crc(backend):
            backend._eeprom[0][14] ^= 1

        runtime._submit(damage_crc)
        invalid, data = generate(1, preserve_identity=True)
        assert invalid["preserve_identity"] == {"preserved": False} and data == original
    finally:
        runtime.shutdown()


def test_batch_checks_live_topology_even_when_all_known_slaves_answer(tmp_path, monkeypatch):
    def changed(_backend, position):
        assert position is None
        raise TopologyChangedError("从站数量已变化")

    monkeypatch.setattr(bridge, "EthercatBackend", MockBackend)
    monkeypatch.setattr(MockBackend, "check_write_topology", changed, raising=False)
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        assert len(runtime.dispatch("read_states", {})) == 3
        with pytest.raises(TopologyChangedError, match="从站数量已变化"):
            runtime.dispatch("read_states", {"check_topology": True})
    finally:
        runtime.shutdown()


def test_sii_generate_keeps_xml_capacity_when_connected_eeprom_size_differs(tmp_path, workspace) -> None:
    runtime = BridgeRuntime(
        RecordingWriter(),
        backend_factory=MockBackend,
        audit_path=tmp_path / "audit.jsonl",
        rediscovery_timeout_s=0,
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        source = workspace / "ESI示例" / "SlaveCTT_900e80.xml"
        loaded = runtime.dispatch("esi_load", {"path": str(source)})
        document = runtime.documents[loaded["document_id"]]
        runtime.documents[loaded["document_id"]] = replace(
            document,
            devices=(replace(document.devices[0], byte_size=4096), *document.devices[1:]),
        )

        target = runtime.dispatch(
            "sii_generate",
            {"document_id": loaded["document_id"], "ordinal": 0},
        )
        assert target["size"] == 4096
        assert target["device"].byte_size == 4096
        assert runtime.documents[loaded["document_id"]].devices[0].byte_size == 4096
    finally:
        runtime.shutdown()


def test_blank_eeprom_raw_read_and_bound_flash_do_not_require_init(tmp_path, workspace, monkeypatch) -> None:
    guarded_positions = []
    reject_target = False

    def check_write_topology(backend, position):
        guarded_positions.append(position)
        if reject_target:
            raise TopologyChangedError("总线拓扑已变化，请重新扫描")

    monkeypatch.setattr(bridge, "EthercatBackend", MockBackend)
    monkeypatch.setattr(MockBackend, "check_write_topology", check_write_topology, raising=False)
    runtime = BridgeRuntime(
        RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl",
    )
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        runtime._submit(lambda backend: backend._eeprom[0].__setitem__(slice(None), b"\xff" * 2048))
        runtime.dispatch("scan", {})
        header = runtime.dispatch("eeprom_header", {"position": 1})
        assert header["sii_status"] == "blank" and header["size"] is None
        assert header["config_data"] == b"\xff" * 14
        with pytest.raises(ValueError, match="容量未知"):
            runtime.dispatch("eeprom_read", {"position": 1})
        raw = runtime.dispatch("eeprom_read", {"position": 1, "capacity": 2048})
        assert raw["data"] == b"\xff" * 2048 and not raw["sii_valid"]
        loaded = runtime.dispatch("esi_load", {"path": str(workspace / "ESI示例" / "SlaveCTT_900e80.xml")})
        with pytest.raises(ValueError, match="设备型号"):
            runtime.dispatch("sii_generate", {"document_id": loaded["document_id"], "ordinal": -1})
        target = runtime.dispatch("sii_generate", {"document_id": loaded["document_id"], "ordinal": 0, "position": 1})
        with pytest.raises(RuntimeError, match="已变化"):
            runtime.dispatch("eeprom_flash", {"position": 2, "target_id": target["target_id"]})
        reject_target = True
        with pytest.raises(TopologyChangedError, match="总线拓扑已变化"):
            runtime.dispatch("eeprom_flash", {"position": 1, "target_id": target["target_id"]})
        assert guarded_positions == [1]
        reject_target = False
        runtime.dispatch("request_state", {"position": 1, "state": 2})
        result = runtime.dispatch("eeprom_flash", {"position": 1, "target_id": target["target_id"], "auto_reset": False})
        assert result["success"] and runtime.slaves[0].state is EtherCatState.PRE_OP
        assert guarded_positions == [1, 1, 1]
        runtime.dispatch("scan", {})
        assert runtime.slaves[0].state is EtherCatState.PRE_OP
        with pytest.raises(RuntimeError, match="已变化"):
            runtime.dispatch("eeprom_flash", {"position": 1, "target_id": target["target_id"]})
    finally:
        runtime.shutdown()


@pytest.mark.parametrize(("raw", "success"), [(2, False), (0x14, False), (0x64, True)])
def test_reconfig_bridge_requires_safe_op_without_error_indication(monkeypatch, raw, success):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        submit = runtime._submit

        def submit_with_state(operation, *args, **kwargs):
            result = submit(operation, *args, **kwargs)
            if operation == "read_states":
                return [replace(slave, raw_state=raw, state=EtherCatState(raw & 0x0F), al_status=0x1234)
                        for slave in result]
            return result

        monkeypatch.setattr(runtime, "_submit", submit_with_state)
        if success:
            runtime.dispatch("reconfig", {"position": 1})
            assert runtime.slaves[0].al_status == 0x1234
        else:
            with pytest.raises(RuntimeError, match="状态复核未通过"):
                runtime.dispatch("reconfig", {"position": 1})
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("raw", [0x02, 0x12, 0x04])
def test_reconfig_bridge_checks_raw_target_and_returns_notice(monkeypatch, raw):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        notice = "恢复 OP 需要全总线 PDO 映射，已停在 PREOP"
        slave = replace(runtime.slaves[0], raw_state=raw, state=EtherCatState(raw & 0x0F))

        def submit(operation, *args, **kwargs):
            if operation == "reconfig_with_result":
                return ReconfigResult(True, EtherCatState.PRE_OP, notice)
            assert operation == "read_states"
            return [slave, *runtime.slaves[1:]]

        monkeypatch.setattr(runtime, "_submit", submit)
        if raw == 0x02:
            assert runtime.dispatch("reconfig", {"position": 1})["notice"] == notice
        else:
            with pytest.raises(RuntimeError, match="状态复核未通过"):
                runtime.dispatch("reconfig", {"position": 1})
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("include_session", [False, True])
@pytest.mark.parametrize("method", ["sdo_write", "eeprom_read", "eeprom_backup"])
def test_queued_station_command_is_rejected_after_rescan(monkeypatch, tmp_path, include_session, method):
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, backend_factory=MockBackend)
    queued = threading.Event()
    lock = runtime._command_lock
    writes = []

    class QueueLock:
        acquire = lock.acquire
        release = lock.release

        def __enter__(self):
            queued.set()
            lock.acquire()

        def __exit__(self, *_args):
            lock.release()

    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        monkeypatch.setattr(runtime, "_command_lock", QueueLock())
        monkeypatch.setattr(MockBackend, "sdo_write", lambda *args: writes.append(args))
        reads = []
        read = MockBackend.eeprom_read_block

        def record_read(*args):
            reads.append(args)
            return read(*args)

        monkeypatch.setattr(MockBackend, "eeprom_read_block", record_read)
        params = ({"index": 0x2000, "subindex": 0, "data": "01"} if method == "sdo_write"
                  else {"capacity": 2, "directory": str(tmp_path)})
        request = {"id": 1, "protocol": runtime.registry.protocol_version, "method": method,
                   "params": {"position": 1, **params}}
        if include_session:
            request["session_id"] = runtime.session_id
        with lock:
            write = threading.Thread(target=_handle_request, args=(runtime, writer, request), daemon=True)
            write.start()
            assert queued.wait(1)
            runtime.master_state.scan_succeeded(runtime.slaves)
        write.join(timeout=1)
        assert not write.is_alive()
        assert not writes
        assert not reads and not list(tmp_path.glob("*.bin"))
        error = writer.messages[-1]["error"]
        assert error["code"] == "SESSION_CHANGED"
        assert error["user_message"] == "从站列表已更新，请重新操作"
        assert error["operation_result"] == "failed"
    finally:
        runtime.shutdown()


def test_esi_library_list_returns_all_devices(workspace) -> None:
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)  # type: ignore[arg-type]
    try:
        result = runtime.dispatch("esi_library_list", {"directory": str(workspace / "xml列表")})
        assert result["directory"] == str((workspace / "xml列表").resolve())
        assert result["entries"]
        assert all(entry["path"].lower().endswith(".xml") for entry in result["entries"])
        assert all(len(entry["config_data"]) >= 10 for entry in result["entries"])
    finally:
        runtime.shutdown()


def test_overview_op_timeout_reports_the_slave_that_failed_before_cleanup(monkeypatch):
    request_state = MockBackend.request_state

    def fail_op(backend, position, state, timeout_us, **kwargs):
        if state is EtherCatState.OP and position == 2:
            request = _StateRequest(timeout_us, time.monotonic(), state, observed={1: (8, 0), 2: (4, 0), 3: (8, 0)})
            request.begin("transition", state, (2,))
            raise StateRequestFailure(request, StateTransitionTimeoutError("native OP timeout"))
        return request_state(backend, position, state, timeout_us, **kwargs)

    monkeypatch.setattr(MockBackend, "request_state", fail_op)
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": 0, "state": 8})
        assert str(caught.value) == "从站 2 请求 OP 超时，仍为 SAFEOP"
        assert not runtime.cycle_running
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("al_code", [0, 0x0011])
def test_state_request_failure_reports_al_error_without_raw_transport_detail(monkeypatch, al_code):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        submit = runtime._submit

        def fail_state_request(operation, *args, **kwargs):
            if operation == "request_state":
                raise AlControlWriteError("APWR 0x0120 写入失败，WKC=0")
            if operation == "read_states":
                return [replace(slave, state=EtherCatState.INIT, raw_state=1, al_status=al_code)
                        for slave in submit(operation, *args, **kwargs)]
            return submit(operation, *args, **kwargs)

        monkeypatch.setattr(runtime, "_submit", fail_state_request)
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": 1, "state": 4})
        message = str(caught.value)
        assert "SAFEOP" in message
        assert "AL 状态 0x0001" not in message
        assert "APWR" not in message and "WKC" not in message
        if al_code:
            assert "AL 状态码 0x0011" in message
            assert "无法确认请求结果" not in message
        else:
            assert "AL 状态码" not in message
            assert message == "从站 1：SAFEOP 请求未完成；无法确认请求结果"
    finally:
        runtime.shutdown()


def test_state_request_timeout_uses_actual_wait_and_transition(monkeypatch):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        runtime.dispatch("request_state", {"position": 1, "state": int(EtherCatState.INIT)})
        submit = runtime._submit

        def time_out(operation, *args, **kwargs):
            if operation == "request_state":
                assert args[2] == 2_000_000
                raise StateTransitionTimeoutError("AL status 0x0001, AL status code 0x0000")
            return submit(operation, *args, **kwargs)

        monkeypatch.setattr(runtime, "_submit", time_out)
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": 1, "state": int(EtherCatState.PRE_OP)})
        assert str(caught.value) == "从站 1 请求 PREOP 超时，仍为 INIT"
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("phase,cause,requested,step,current,expected", [
    ("transition", StateTransitionTimeoutError("pending PDI"), 4, 2, 1,
     "从站 1 请求 SAFEOP 超时，仍为 INIT"),
    ("transition", StateTransitionTimeoutError("target state not reached"), 4, 4, 2,
     "从站 1 请求 SAFEOP 超时，仍为 PREOP"),
    ("pdo_mapping", StateTransitionTimeoutError("mapping deadline reached"), 4, 4, 2,
     "从站 1 请求 SAFEOP 超时，仍为 PREOP"),
    ("initialization", StateTransitionTimeoutError("initialization deadline reached"), 4, 2, 1,
     "从站 1 请求 SAFEOP 超时，仍为 INIT"),
    ("transition", StateTransitionTimeoutError("pending PDI"), 2, 2, 1,
     "从站 1 请求 PREOP 超时，仍为 INIT"),
    ("initialization", RuntimeError("native initialization failed"), 4, 2, 1,
     "从站 1：SAFEOP 请求未完成；当前为 INIT"),
    ("pdo_mapping", RuntimeError("config_map failed"), 4, 4, 2,
     "从站 1：SAFEOP 请求未完成；当前为 PREOP"),
    ("transition", StateRegisterReadError("APRD WKC=0"), 2, 2, 1,
     "从站 1：PREOP 请求未完成；当前为 INIT"),
    ("refresh", RuntimeError("state read failed"), 2, 2, 2,
     "从站 1：PREOP 请求未完成；当前为 PREOP"),
])
def test_manual_state_failure_reports_actual_stage(monkeypatch, phase, cause, requested, step, current, expected):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        submit = runtime._submit
        request = _StateRequest(2_000_000, time.monotonic() + 2, EtherCatState(step))
        request.initial_states = {1: EtherCatState.INIT}
        request.observed = {1: (current, 0)}
        request.begin(phase, EtherCatState(step), (1,))

        def fail_request(operation, *args, **kwargs):
            if operation == "request_state":
                raise StateRequestFailure(request, cause)
            if operation == "read_states":
                return [replace(slave, state=EtherCatState(current), raw_state=current, al_status=0)
                        for slave in submit(operation, *args, **kwargs)]
            return submit(operation, *args, **kwargs)

        monkeypatch.setattr(runtime, "_submit", fail_request)
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": 1, "state": requested})
        assert str(caught.value) == expected
        assert caught.value.details["phase"] == phase
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("refresh_fails", [False, True])
def test_manual_state_failure_keeps_al_code_when_later_refresh_clears_or_fails(monkeypatch, refresh_fails):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        submit = runtime._submit
        request = _StateRequest(2_000_000, time.monotonic() + 2, EtherCatState.PRE_OP)
        request.observed = {1: (1, 0)}
        request.begin("transition", EtherCatState.PRE_OP, (1,))
        request.observed[1] = (0x11, 0x0016)

        def fail_request(operation, *args, **kwargs):
            if operation == "request_state":
                raise StateRequestFailure(request, RuntimeError("slave AL error"))
            if operation == "read_states":
                if refresh_fails:
                    raise RuntimeError("no state response")
                return [replace(slave, state=EtherCatState.INIT, raw_state=1, al_status=0)
                        for slave in submit(operation, *args, **kwargs)]
            return submit(operation, *args, **kwargs)

        monkeypatch.setattr(runtime, "_submit", fail_request)
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": 1, "state": 2})
        assert caught.value.details["observations"] == [{"position": 1, "raw_state": 0x11, "al_status": 0x0016}]
        assert "AL 状态码 0x0016" not in str(caught.value)
        if refresh_fails:
            assert str(caught.value) == "从站 1 状态未确认"
            assert runtime.slaves[0].state_error_kind == "read_failed"
    finally:
        runtime.shutdown()


def test_manual_state_request_keeps_worker_failure_as_service_error(monkeypatch):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})

        def stall(operation, *args, **kwargs):
            assert operation == "request_state"
            runtime._worker_stalled = True
            raise TimeoutError("native call did not return")

        monkeypatch.setattr(runtime, "_submit", stall)
        with pytest.raises(TimeoutError) as caught:
            runtime.dispatch("request_state", {"position": 1, "state": 2})
        error = _structured_error(
            caught.value, request_id=1, method="request_state",
            spec=runtime.registry.require("request_state"), session_id=runtime.session_id,
        )
        assert error["code"] == "WORKER_STALLED"
        assert "通信服务无响应" in error["user_message"]
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("raw_state,state_nibble,al_code", [(0x1600, "0x00", 0x1600), (0x1606, "0x06", 0x1600), (0x1606, "0x06", 0)])
def test_pdo_failure_with_invalid_refresh_keeps_stage_and_per_slave_observations(monkeypatch, raw_state, state_nibble, al_code):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        initial = list(runtime.slaves)
        request = _StateRequest(2_000_000, time.monotonic() + 2, EtherCatState.SAFE_OP)
        request.initial_states = {1: EtherCatState.PRE_OP}
        request.observed = {1: (2, 0)}
        request.begin("pdo_mapping", EtherCatState.SAFE_OP, (1,))
        invalid = replace(initial[0], state=EtherCatState.PRE_OP, raw_state=raw_state,
                          al_status=al_code, observed_al_status=al_code,
                          state_error=f"AL 状态值无效：0x{raw_state:04X}", state_error_kind="invalid_state",
                          last_confirmed_state=EtherCatState.PRE_OP)

        def fail(operation, *args, **kwargs):
            if operation == "request_state":
                raise StateRequestFailure(request, RuntimeError("config_map failed"))
            if operation == "read_states":
                raise StateReadFailure([invalid, *initial[1:]])
            pytest.fail(operation)

        monkeypatch.setattr(runtime, "_submit", fail)
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": 1, "state": 4})
        error = _structured_error(caught.value, request_id=1, method="request_state",
                                  spec=runtime.registry.require("request_state"), session_id=runtime.session_id)
        expected = f"从站 1：SAFEOP 请求未完成；当前为未知状态({state_nibble})" if al_code else "从站 1 状态未确认"
        if al_code:
            expected += "；AL 状态码 0x1600（未知状态码）"
        assert error["user_message"] == expected
        assert "网络" not in error["user_message"] and "供电" not in error["user_message"]
        assert error["code"] == "STATE_REQUEST_FAILED" and error["category"] == "configuration"
        assert error["operation_result"] == "failed" and error["details"]["phase"] == "pdo_mapping"
        assert runtime.slaves[0] == invalid
        assert runtime.slaves[1:] == initial[1:]
    finally:
        runtime.shutdown()



@pytest.mark.parametrize(("kind", "text", "expected"), [
    ("no_response", "读取从站状态无应答（AL 状态 WKC=0，AL 状态码 WKC=0）", "从站 2 无应答（WKC=0），请检查连接"),
    ("no_response", "未收到返回帧", "从站 2 无应答，请检查连接"),
    ("invalid_state", "AL 状态值无效：0x0005", "从站 2 状态读取失败，请检查连接"),
    ("link_disconnected", "网卡没有链路", "网卡没有链路，请检查网线和从站电源"),
])
def test_state_refresh_failure_names_the_slave_and_the_cause(kind, text, expected):
    slaves = _rust_test_slaves(2, state=EtherCatState.OP)
    failure = StateReadFailure([slaves[0], replace(slaves[1], state_error=text, state_error_kind=kind)])
    error = _structured_error(failure, request_id=1, method="read_states",
                              spec=load_command_registry().require("read_states"), session_id=1)
    assert error["user_message"] == expected


@pytest.mark.parametrize("method", ["eeprom_flash", "eeprom_restore"])
def test_eeprom_auto_reset_lists_slaves_again(tmp_path, method):
    runtime = BridgeRuntime(
        RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl",
        rediscovery_timeout_s=0,
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        positions = [slave.position for slave in runtime.slaves]
        source = tmp_path / "target.bin"
        source.write_bytes(b"\xAA\xBB\xCC\xDD")
        if method == "eeprom_flash":
            target = runtime.dispatch("eeprom_bin_load", {"path": str(source)})
            params = {"position": 1, "target_id": target["target_id"], "auto_reset": True}
        else:
            params = {"position": 1, "path": str(source), "auto_reset": True}
        result = runtime.dispatch(method, params)
        assert result["success"] is True
        assert result["result"].reset_sequence == (True, True, True)
        assert result["result"].rediscovered is True
        snapshot = runtime.snapshot()
        assert snapshot["phase"] == "bus_scanned"
        assert [slave.position for slave in snapshot["slaves"]] == positions
        assert result["slaves"] == runtime.slaves
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("method", ["eeprom_flash", "eeprom_restore"])
def test_interrupted_programming_invalidates_sii_until_rescan(tmp_path, method):
    class FlashBackend(MockBackend):
        def eeprom_write(self, position, word_address, data):
            if word_address == 12:
                raise CommunicationError("WKC=0")
            super().eeprom_write(position, word_address, data)

    runtime = BridgeRuntime(RecordingWriter(), backend_factory=FlashBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        station, other = runtime.slaves[:2]
        assert station.sii_status == "header_valid" and station.eeprom_capacity
        source = tmp_path / "target.bin"
        source.write_bytes(bytes.fromhex(station.eeprom_prefix) + bytes(16))
        target = runtime.dispatch("eeprom_bin_load", {"path": str(source)})
        with pytest.raises(CommunicationError, match="WKC=0"):
            runtime.dispatch(method, {"position": 1, "path": str(source), "target_id": target["target_id"]})
        assert runtime.slaves[0].eeprom_prefix is None and not runtime.slaves[0].eeprom_written
        runtime.dispatch("eeprom_read", {"position": 1, "capacity": 128})
        current = runtime.slaves[0]
        assert current.eeprom_prefix == station.eeprom_prefix
        assert current.sii_status == "unknown" and current.sii_error is None
        assert current.eeprom_capacity is None and current.identity_valid is None
        assert runtime.slaves[1] == other
        runtime.dispatch("scan", {})
        assert runtime.slaves[0].sii_status == "invalid"
    finally:
        runtime.shutdown()


def test_eeprom_write_and_reset_refresh_only_selected_station(tmp_path):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        before = runtime.slaves[0]
        source = tmp_path / "target.bin"
        prefix = bytes.fromhex("8D 0E 03 44 88 13 00 00 00 00 00 00 00 00 E4 00")
        source.write_bytes(prefix)
        runtime.dispatch("eeprom_restore", {"position": 2, "path": str(source), "auto_reset": False})
        assert runtime.slaves[1].eeprom_written and runtime.slaves[1].pdi_type != 0x8d
        assert runtime.slaves[1].eeprom_prefix == prefix.hex(" ").upper()
        runtime.dispatch("register_reset", {"position": 2})
        assert not runtime.slaves[1].eeprom_written and runtime.slaves[1].pdi_type == 0x8d
        assert runtime.slaves[0] == before
        assert runtime.dispatch("sync_mapping", {"position": 2})["sms"][0]["expected"] == 128
    finally:
        runtime.shutdown()


def test_register_reset_failure_refreshes_states_without_invalidating_topology(tmp_path, monkeypatch):
    runtime = BridgeRuntime(
        RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl",
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        runtime._update_eeprom_info(1, eeprom_written=True)
        session_before = runtime.session_id
        original_submit = runtime._submit
        calls = []

        def submit(operation, *args, **kwargs):
            calls.append(operation)
            return original_submit(operation, *args, **kwargs)

        def fail_reset(*_args, **_kwargs):
            raise RuntimeError("RES write failed")

        monkeypatch.setattr(runtime, "_submit", submit)
        monkeypatch.setattr(ResetService, "reset_ecat", fail_reset)
        with pytest.raises(RuntimeError, match="RES write failed"):
            runtime.dispatch("register_reset", {"position": 1})
        assert calls[-1] == "read_states"
        assert runtime.slaves[0].eeprom_written
        snapshot = runtime.snapshot()
        assert snapshot["session_id"] == session_before
        assert snapshot["phase"] == "bus_scanned"
        assert len(snapshot["slaves"]) == 3
        assert snapshot["last_error"] is None
    finally:
        runtime.shutdown()


def test_eeprom_readback_mismatch_lasts_until_success_or_scan(tmp_path):
    class MismatchBackend(MockBackend):
        def eeprom_write(self, position, word_address, data):
            if word_address == 9:
                data = b"\xAB\x00"
            super().eeprom_write(position, word_address, data)

    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MismatchBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        path = tmp_path / "image.bin"
        path.write_bytes(bytes(20))
        target = runtime.dispatch("eeprom_bin_load", {"path": str(path)})
        params = {"position": 1, "target_id": target["target_id"]}
        assert not runtime.dispatch("eeprom_flash", params)["success"]
        runtime.dispatch("read_states", {})
        slaves = _json_value(runtime.snapshot()["slaves"])
        assert slaves[0]["eeprom_readback_mismatch"] and not slaves[1].get("eeprom_readback_mismatch")
        path.write_bytes(bytes(18) + b"\xAB\x00")
        assert runtime.dispatch("eeprom_restore", {"position": 1, "path": str(path)})["success"]
        assert not _json_value(runtime.snapshot()["slaves"])[0].get("eeprom_readback_mismatch")
        assert not runtime.dispatch("eeprom_flash", params)["success"]
        runtime.dispatch("scan", {})
        assert not _json_value(runtime.snapshot()["slaves"])[0].get("eeprom_readback_mismatch")
    finally:
        runtime.shutdown()


def test_bin_target_is_frozen_and_writes_over_changed_old_sii(tmp_path):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        raw = b"\x10\x20\x30"
        source = tmp_path / "original.bin"
        source.write_bytes(raw)
        target = runtime.dispatch("eeprom_bin_load", {"path": str(source), "position": 1})
        source.write_bytes(b"changed")
        # Contents changed since scanning must not prevent repairing the selected ESC.
        runtime._submit(lambda backend: backend._eeprom[0].__setitem__(slice(None), b"\xff" * 2048))
        result = runtime.dispatch("eeprom_flash", {"position": 1, "target_id": target["target_id"]})
        assert result["success"]
        assert result["result"].reset_sequence is None
        assert result["result"].bytes_read_back == 3
        actual = runtime._submit(lambda backend: bytes(backend._eeprom[0][:4]))
        assert actual == raw + b"\xff"
        read = runtime.dispatch("eeprom_read", {"position": 1, "target_id": target["target_id"], "capacity": 4})
        assert read["data"] == actual and read["comparison"].equal
        short = runtime.dispatch("eeprom_read", {"position": 1, "target_id": target["target_id"], "capacity": 2})
        assert not short["comparison"].equal and short["comparison"].differing_bytes == 0
        with pytest.raises(RuntimeError, match="已变化"):
            runtime.dispatch("eeprom_flash", {"position": 2, "target_id": target["target_id"]})
        runtime.dispatch("scan", {})
        with pytest.raises(RuntimeError, match="已变化"):
            runtime.dispatch("eeprom_flash", {"position": 1, "target_id": target["target_id"]})
    finally:
        runtime.shutdown()


def test_bin_library_accepts_raw_images_and_rejects_empty_files(tmp_path):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        (tmp_path / "raw.BIN").write_bytes(b"\xff")
        (tmp_path / "empty.bin").write_bytes(b"")
        result = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})
        assert len(result["entries"]) == 1 and len(result["errors"]) == 1
        entry = result["entries"][0]
        assert entry["ordinal"] == -1 and entry["byte_size"] == 1
        with pytest.raises(ValueError, match="BIN 是空文件"):
            runtime.dispatch("eeprom_bin_load", {"path": str(tmp_path / "empty.bin")})
    finally:
        runtime.shutdown()


@pytest.mark.parametrize(("stage", "code", "user_message", "detail"), [
    ("write", "EEPROM_WRITE_INTERRUPTED", "写入中断，EEPROM 可能只写入了一部分，请检查连接后重新烧录",
     "word 0x0001（字节地址 0x0002）写入失败；已写入 1 Word：WKC=0"),
    ("readback", "EEPROM_READBACK_FAILED", "已写入，但没有读回来核对，请检查连接后重新读取", "完整回读失败：WKC=0"),
    ("not_sent", "COMMUNICATION", "EEPROM 操作失败：从站不在线", "已写入 0 Word：从站不在线"),
    ("offline", "VALIDATION", "EEPROM 操作失败，请检查输入参数", "Slave 4 is not available"),
    ("oversize", "VALIDATION", "BIN 超过 128 KB，请选择较小的文件", "128 KB"),
    ("empty", "VALIDATION", "BIN 是空文件", "空文件"),
])
def test_eeprom_flash_failure_message_depends_on_phase(tmp_path, stage, code, user_message, detail):
    class FlashBackend(MockBackend):
        def eeprom_write(self, position, word_address, data):
            if stage == "write" and word_address == 1:
                raise CommunicationError("WKC=0")
            if stage == "not_sent":
                raise RustNotSent("从站不在线")
            super().eeprom_write(position, word_address, data)

        def eeprom_read_block(self, position, word_address, size):
            if stage == "readback":
                raise CommunicationError("WKC=0")
            return super().eeprom_read_block(position, word_address, size)

    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, backend_factory=FlashBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        path = tmp_path / "target.bin"
        path.write_bytes(bytes({"oversize": 128 * 1024 + 1, "empty": 0}.get(stage, 4)))
        method = "eeprom_bin_load" if stage in {"oversize", "empty"} else "eeprom_flash"
        if method == "eeprom_flash":
            target = runtime.dispatch("eeprom_bin_load", {"path": str(path)})
            params = {"position": 4 if stage == "offline" else 1, "target_id": target["target_id"]}
        else:
            params = {"path": str(path)}
        _handle_request(runtime, writer, {
            "protocol": runtime.registry.protocol_version, "id": 1, "method": method,
            "params": params, "session_id": runtime.session_id,
        })
        response = writer.messages[-1]
        assert not response["ok"]
        error = response["error"]
        assert error["operation_result"] == "failed"
        assert (error["code"], error["user_message"]) == (code, user_message)
        assert detail in error["message"]
    finally:
        runtime.shutdown()


def _rust_test_slaves(count: int = 2, state: EtherCatState = EtherCatState.PRE_OP) -> list[SlaveInfo]:
    return [
        SlaveInfo(
            position, f"Slave {position}", SlaveIdentity(1, 2, 3, position), state, 0, 2, 2,
            chip_model="ET1100", register_family="ET1100_COMPATIBLE",
        )
        for position in range(1, count + 1)
    ]


def _rust_test_runtime(monkeypatch, writer: RecordingWriter, slaves: list[SlaveInfo]) -> BridgeRuntime:
    monkeypatch.setattr(BridgeRuntime, "_idle_monitor_loop", lambda self: None)
    runtime = BridgeRuntime(writer, audit_path=None)
    runtime.master_state.connect_succeeded("adapter")
    runtime.master_state.scan_succeeded(slaves)
    return runtime


def test_rust_bridge_request_state_routes_with_period_without_stopping_other_members(monkeypatch) -> None:
    writer = RecordingWriter()
    runtime = _rust_test_runtime(monkeypatch, writer, _rust_test_slaves())
    calls: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    def fake_submit(operation, *args, **kwargs):
        calls.append((operation, args, kwargs))
        return list(runtime.slaves)

    monkeypatch.setattr(runtime, "_submit", fake_submit)
    try:
        runtime.dispatch("request_state", {"position": 2, "state": 4, "cycle_period_ms": 20})
        assert calls[-1][0] == "request_state"
        assert calls[-1][1] == (2, EtherCatState.SAFE_OP, 2_000_000)
        assert calls[-1][2]["cycle_period_ms"] == 20
        assert all(call[0] != "stop_cycle" for call in calls)

        runtime._apply_worker_events([
            WorkerEvent("cycle_members", {"period_ms": 20, "positions": [2]}, runtime.session_id),
        ])
        assert runtime.cycle_running and runtime._cycle_positions == {2}

        calls.clear()
        runtime.dispatch("request_state", {"position": 1, "state": 4})
        assert [(call[0], call[1][:2]) for call in calls] == [
            ("request_state", (1, EtherCatState.SAFE_OP)),
        ]
        assert calls[-1][2]["cycle_period_ms"] == 20
        assert all(call[0] != "stop_cycle" for call in calls)

        calls.clear()
        runtime.dispatch("request_state", {"position": 2, "state": 8, "cycle_period_ms": 4})
        assert calls[-1][2]["cycle_period_ms"] == 4
        calls.clear()
        runtime.dispatch("request_state", {"position": 2, "state": 8, "cycle_period_ms": 2})
        assert calls[-1][2]["cycle_period_ms"] == 2
        with pytest.raises(ValueError, match="cycle_period_ms"):
            runtime.dispatch("request_state", {"position": 1, "state": 4, "cycle_period_ms": 7})
        calls.clear()
        sync = {"1": {"mode": "dc", "shift_us": 300, "assign_activate": 0x0300}}
        with pytest.raises(StateRequestDisplayError, match="从站 1 的 DC 同步需要至少 4 ms"):
            runtime.dispatch("request_state", {"position": 1, "state": 4, "cycle_period_ms": 2, "sync": sync})
        assert not calls
        runtime.dispatch("request_state", {"position": 1, "state": 4, "cycle_period_ms": 4, "sync": sync})
        assert calls[-1][2]["sync"] == sync
        assert calls[-1][1] == (1, EtherCatState.SAFE_OP, 8_000_000)
    finally:
        runtime.shutdown()


def test_rust_bridge_all_states_continues_and_reports_each_failed_station(monkeypatch) -> None:
    slaves = _rust_test_slaves(3, state=EtherCatState.SAFE_OP)
    runtime = _rust_test_runtime(monkeypatch, RecordingWriter(), slaves)
    requested = []

    def fake_submit(operation, *args, **kwargs):
        if callable(operation):
            assert kwargs["write_position"] == 0
            return None
        if operation == "read_states":
            return list(slaves)
        assert operation == "request_state"
        position, state, timeout_us = args
        assert kwargs["write_position"] == position
        assert timeout_us == 2_000_000
        requested.append(position)
        if position != 2:
            request = _StateRequest(timeout_us, time.monotonic() + 2, state)
            request.begin("transition", state, (position,))
            request.observed = {position: (4, 0)}
            raise StateRequestFailure(request, StateTransitionTimeoutError("timeout"))
        slaves[position - 1] = replace(slaves[position - 1], state=state, raw_state=int(state))
        return list(slaves)

    monkeypatch.setattr(runtime, "_submit", fake_submit)
    try:
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": 0, "state": 8})
        assert requested == [1, 2, 3]
        assert str(caught.value) == (
            "从站 1 请求 OP 超时，仍为 SAFEOP；从站 3 请求 OP 超时，仍为 SAFEOP"
        )
        assert caught.value.details["positions"] == [1, 3]
        assert runtime.slaves[1].state is EtherCatState.OP
    finally:
        runtime.shutdown()


def test_rust_bridge_all_states_routes_sync_by_station(monkeypatch) -> None:
    slaves = _rust_test_slaves(4, state=EtherCatState.SAFE_OP)
    runtime = _rust_test_runtime(monkeypatch, RecordingWriter(), slaves)
    calls = []

    def fake_submit(operation, *args, **kwargs):
        calls.append((operation, args, kwargs))
        return list(slaves)

    monkeypatch.setattr(runtime, "_submit", fake_submit)
    sync = {"3": {"mode": "dc", "shift_us": -100}, "1": {"mode": "sm"}, "2": {"mode": "dc"}}
    try:
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": None, "state": 8, "cycle_period_ms": 2, "sync": sync})
        assert caught.value.details["positions"] == [2, 3]
        assert str(caught.value) == (
            "从站 2 的 DC 同步需要至少 4 ms 周期，请在“设置”中修改；"
            "从站 3 的 DC 同步需要至少 4 ms 周期，请在“设置”中修改"
        )
        assert not calls

        runtime.dispatch("request_state", {"position": None, "state": 8, "cycle_period_ms": 4, "sync": sync})
        requests = [(args, kwargs) for method, args, kwargs in calls if method == "request_state"]
        assert [args for args, _ in requests] == [(p, EtherCatState.OP, 8_000_000) for p in (1, 2, 3, 4)]
        assert [kwargs.get("sync") for _, kwargs in requests] == [{key: sync[key]} for key in ("1", "2", "3")] + [None]
        assert "sync" not in requests[-1][1]
    finally:
        runtime.shutdown()


def test_rust_bridge_stop_cycle_stops_only_cycle_members(monkeypatch) -> None:
    writer = RecordingWriter()
    runtime = _rust_test_runtime(monkeypatch, writer, _rust_test_slaves(3))
    runtime._apply_worker_events([
        WorkerEvent("cycle_members", {"period_ms": 10, "positions": [2, 3]}, runtime.session_id),
    ])
    calls: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    def fake_submit(operation, *args, **kwargs):
        calls.append((operation, args, kwargs))
        return list(runtime.slaves)

    monkeypatch.setattr(runtime, "_submit", fake_submit)
    try:
        result = runtime.dispatch("stop_cycle", {})
        assert result["running"] is False
        assert runtime.snapshot()["cycle_run_id"] is None
        assert [(call[1][0], call[1][1]) for call in calls if call[0] == "request_state"] == [
            (2, EtherCatState.SAFE_OP), (3, EtherCatState.SAFE_OP),
        ]
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("method", ["stop_cycle", "disconnect"])
@pytest.mark.parametrize("lost_topology", [False, True])
def test_rust_stop_with_missing_station_stops_frames_and_preserves_worker(monkeypatch, method, lost_topology):
    writer = RecordingWriter()
    slaves = _rust_test_slaves(3, EtherCatState.OP)
    runtime = _rust_test_runtime(monkeypatch, writer, slaves)
    runtime.worker.wait_ready(5)
    backend = runtime.worker._backend
    channel = RustBusTransport("offline")
    backend._passive = channel
    backend._connected = True
    backend._slaves = list(slaves)
    backend._sync_rust_slaves()
    calls = []

    def check(position):
        if lost_topology:
            raise TopologyChangedError("missing station")

    def request(position, state, *_args, **_kwargs):
        calls.append(("request", position))
        if position == 2:
            raise StateTransitionTimeoutError("no AL response")
        backend._apply_rust_state_result(position, {"al_status": int(state), "al_code": 0}, None)
        return list(backend._slaves)

    def stop_station(position, _timeout):
        calls.append(("confirm", position))
        if position == 2:
            raise bridge.RustStationAddressError("WKC=0")
        return {"al_status": 4, "al_code": 0}

    monkeypatch.setattr(backend, "request_state", request)
    monkeypatch.setattr(channel, "check_write_topology", check)
    monkeypatch.setattr(channel, "stop_station", stop_station)
    monkeypatch.setattr(channel, "cycle_stop", lambda: calls.append(("stop", None)))
    monkeypatch.setattr(channel, "close", lambda: {"restored": True})
    runtime._apply_worker_events([WorkerEvent("cycle_members", {"positions": [1, 2, 3]}, runtime.session_id)])
    try:
        result = runtime.dispatch(method, {})
        if lost_topology:
            assert calls == [("stop", None), ("confirm", 1), ("confirm", 2), ("confirm", 3)]
        else:
            assert calls == [("request", 1), ("request", 2), ("request", 3), ("stop", None)]
        assert runtime.snapshot()["worker_healthy"] and not runtime.cycle_running
        assert not any(kind == "worker_stalled" for kind, _ in writer.events)
        fault = next(data for kind, data in writer.events if kind == "cycle_fault")
        assert fault["positions"] == [2] and "从站 2" in fault["message"]
        if method == "disconnect":
            assert result == {"connected": False, "restored": True}
            assert not runtime.connected
        else:
            assert result["slaves"][1].state_error_kind == "no_response"
            assert [result["slaves"][i].state for i in (0, 2)] == [EtherCatState.SAFE_OP] * 2
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("mode", ["reject", "mixed", "timeout", "incomplete", "normal"])
def test_stop_preserves_al_rejection_and_clears_dc_only_on_force(monkeypatch, mode):
    writer = RecordingWriter()
    slaves = _rust_test_slaves(3, EtherCatState.OP)
    slaves[0] = replace(slaves[0], state=EtherCatState.SAFE_OP)
    runtime = _rust_test_runtime(monkeypatch, writer, slaves)
    runtime.worker.wait_ready(2)
    backend = runtime.worker._backend
    channel = RustBusTransport("offline")
    backend._passive = channel
    backend._connected = True
    backend._slaves = list(slaves)
    backend._sync_rust_slaves()
    monkeypatch.setattr(channel, "close", lambda: None)
    monkeypatch.setattr(channel, "check_write_topology", lambda position: None)
    monkeypatch.setattr(channel, "aprd", lambda p, a, n, t: ((8 if a == 0x0130 else 0).to_bytes(n, "little"), 1))

    def request(position, *_args):
        if mode == "normal":
            channel._record_event({"event": "cycle_members", "data": {"positions": []}})
            return {"al_status": 4, "al_code": 0}
        if position == 3 or mode == "timeout":
            raise RustTransitionTimeout("timeout")
        error = RustAlError("AL reject")
        error.al_code = 0x1B
        if mode != "incomplete":
            error.al_status = 0x14
        raise error

    def force(method):
        assert method == "cycle_stop"
        channel._record_event({"event": "cycle_members", "data": {"positions": []}})

    monkeypatch.setattr(channel, "request_state", request)
    monkeypatch.setattr(channel, "_request", force)
    positions = [2, 3] if mode == "mixed" else [2]
    channel._record_event({"event": "cycle_members", "data": {"positions": positions}})
    channel._record_event({"event": "process_data", "data": {
        "dc_reference": 1, "slaves": [{"position": 1, "dc_state": "synced"}],
    }})
    runtime._drain_rust_events()
    try:
        result = runtime.dispatch("stop_cycle", {})
        states = result["slaves"]
        message = runtime.snapshot()["last_error"]
        if mode in ("reject", "mixed"):
            assert (states[1].raw_state, states[1].observed_al_status, states[1].state_error_kind) == (0x14, 0x1B, None)
            expected = "周期通信已停止，从站 2 切换到 SAFEOP 时报错（AL 状态码 0x001B）"
            if mode == "mixed":
                assert states[2].raw_state is None
                expected += "；未确认从站 3 已切换到 SAFEOP，请检查连接"
            assert message == expected
        elif mode != "normal":
            assert states[1].raw_state is None and states[1].observed_al_status is None
            assert message == "周期通信已停止，未确认从站 2 已切换到 SAFEOP，请检查连接"
        snapshots = [data for kind, data in writer.events if kind == "process_data"]
        assert snapshots[0].dc_state[0] == "synced"
        assert snapshots[-1].dc_state[0] == ("synced" if mode == "normal" else "off")
        if mode != "normal":
            before = writer.events[:max(i for i, (kind, _) in enumerate(writer.events) if kind == "process_data")]
            assert [data for kind, data in before if kind == "bus_snapshot"][-1]["cycle_running"] is False
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("method", ["stop_cycle", "shutdown"])
def test_stop_skips_members_removed_during_previous_request(monkeypatch, method):
    monkeypatch.setattr(BridgeRuntime, "_event_loop", lambda self: None)
    runtime = _rust_test_runtime(monkeypatch, RecordingWriter(), _rust_test_slaves(2, EtherCatState.OP))
    runtime.worker._publish_event(WorkerEvent("cycle_members", {"positions": [1, 2]}, runtime.session_id))
    calls = []

    def request(operation, position, *_args, **_kwargs):
        calls.append(position)
        runtime.worker._publish_event(WorkerEvent("cycle_members", {"positions": []}, runtime.session_id))
        return runtime.slaves

    monkeypatch.setattr(runtime, "_submit", request)
    try:
        runtime.dispatch(method, {})
        assert calls == [1]
    finally:
        runtime.shutdown()


def test_shutdown_waits_for_op_and_rejects_queued_commands(monkeypatch):
    monkeypatch.setattr(BridgeRuntime, "_idle_monitor_loop", lambda self: None)
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
    backend = runtime.worker._backend
    change_state = backend.request_state
    entered, queued, closing = threading.Event(), threading.Event(), threading.Event()
    lock = runtime._command_lock
    calls = []

    class Gate:
        def __enter__(self):
            if lock.locked():
                queued.set()
            lock.acquire()

        def __exit__(self, *_args):
            lock.release()

        def acquire(self, timeout):
            closing.set()
            return lock.acquire(timeout=timeout)

        release = lock.release

    def request(position, state, *args, **kwargs):
        calls.append((position, state))
        if state == EtherCatState.OP:
            entered.set()
            assert closing.wait(1)
            runtime.worker._publish_event(WorkerEvent("cycle_members", {"positions": [position]}, runtime.session_id))
        return change_state(position, state, *args, **kwargs)

    monkeypatch.setattr(runtime, "_command_lock", Gate())
    monkeypatch.setattr(backend, "request_state", request)
    monkeypatch.setattr(backend, "disconnect", lambda: calls.append(("disconnect", backend._slaves[0].state)))
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(runtime.dispatch, "request_state", {"position": 1, "state": 8})
        assert entered.wait(1)
        second = pool.submit(runtime.dispatch, "request_state", {"position": 2, "state": 8})
        assert queued.wait(1)
        runtime.shutdown()
        first.result()
        with pytest.raises(RuntimeError, match="正在退出"):
            second.result()
    assert calls == [(1, EtherCatState.OP), (1, EtherCatState.SAFE_OP), ("disconnect", EtherCatState.SAFE_OP)]


def test_shutdown_cancels_a_long_read_so_slaves_can_leave_op(monkeypatch):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
    backend = runtime.worker._backend
    reading = threading.Event()
    read, states = backend.eeprom_read_block, []

    def slow_read(*args):
        reading.set()
        time.sleep(0.05)
        return read(*args)

    monkeypatch.setattr(backend, "eeprom_read_block", slow_read)
    monkeypatch.setattr(runtime, "_stop_rust_cycle", lambda *args, **kwargs: states.append("SAFEOP"))
    with ThreadPoolExecutor(1) as pool:
        result = pool.submit(runtime.dispatch, "eeprom_read", {"position": 1, "capacity": 65536})
        assert reading.wait(1)
        runtime.dispatch("shutdown", {})
        assert states == ["SAFEOP"]
        assert result.exception(timeout=1) is not None


def test_shutdown_shares_deadline_across_stations_and_worker(monkeypatch, caplog):
    runtime = _rust_test_runtime(monkeypatch, RecordingWriter(), _rust_test_slaves(11, EtherCatState.OP))
    runtime._apply_worker_events([WorkerEvent("cycle_members", {"positions": list(range(1, 12))}, runtime.session_id)])
    now = 0.0
    calls = []
    waits = []
    stop = runtime.worker.shutdown

    class BusyLock:
        def acquire(self, timeout):
            nonlocal now
            waits.append(timeout)
            now += 1.25
            return True

        def release(self):
            pass

    def shutdown(timeout):
        waits.append(timeout)
        return stop(timeout)

    def request(operation, position, state, budget, **kwargs):
        nonlocal now
        calls.append((position, budget, kwargs["timeout"]))
        now += budget / 1_000_000
        return runtime.slaves

    monkeypatch.setattr(bridge.time, "monotonic", lambda: now)
    monkeypatch.setattr(runtime, "_submit", request)
    monkeypatch.setattr(runtime, "_command_lock", BusyLock())
    monkeypatch.setattr(runtime.worker, "shutdown", shutdown)
    runtime.shutdown()
    assert waits == [2, 0]
    assert [budget for _, budget, _ in calls] == [500_000] * 5 + [250_000]
    assert calls[-1][2] <= 0.25 and "7, 8, 9, 10, 11" in caplog.text


@pytest.mark.parametrize("fails", [False, True])
def test_exit_leaves_op_before_the_worker_stops(monkeypatch, fails):
    runtime = _rust_test_runtime(monkeypatch, RecordingWriter(), _rust_test_slaves(2, EtherCatState.OP))
    runtime.worker.wait_ready(5)
    calls = []
    submit, stop_worker = runtime._submit, runtime.worker.shutdown

    def record(operation, *args, **kwargs):
        if operation != "request_state":
            return submit(operation, *args, **kwargs)
        calls.append((args[0], args[1], args[2]))
        if fails:
            raise TimeoutError("no answer")
        return runtime.slaves

    monkeypatch.setattr(runtime, "_submit", record)
    monkeypatch.setattr(runtime.worker, "shutdown", lambda *a, **k: (calls.append("closed"), stop_worker(*a, **k)))
    runtime._apply_worker_events([WorkerEvent("cycle_members", {"positions": [1, 2]}, runtime.session_id)])
    runtime.dispatch("shutdown", {})
    safe_op = [(p, EtherCatState.SAFE_OP, 500_000) for p in (1, 2)]
    assert calls == [*(safe_op[:1] if fails else safe_op), "closed"]


@pytest.mark.parametrize("method", ["auto_scan", "enumerate_adapters"])
@pytest.mark.parametrize("installed", [False, True])
def test_adapter_list_only_reports_missing_npcap_when_dll_absent(tmp_path, monkeypatch, method, installed):
    monkeypatch.setenv("SystemRoot", str(tmp_path))
    if installed:
        dll = tmp_path / "System32" / "Npcap" / "wpcap.dll"
        dll.parent.mkdir(parents=True)
        dll.touch()

    def fail_list():
        raise PassiveDiscoveryError("enumeration failed")

    monkeypatch.setattr(RustBusTransport, "list_adapters", fail_list)
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, audit_path=None)
    try:
        _handle_request(runtime, writer, {
            "id": 1, "protocol": runtime.registry.protocol_version, "method": method, "params": {},
        })
        error = writer.messages[-1]["error"]
        if installed:
            assert error["code"] == "COMMUNICATION"
        else:
            assert error["code"] == "NPCAP_MISSING"
            assert error["user_message"] == "未检测到 Npcap，请从 npcap.com 下载安装，再点“重新加载网卡”"
    finally:
        runtime.shutdown()


def test_curve_batches_bypass_snapshot_throttle_and_keep_session(monkeypatch) -> None:
    writer = RecordingWriter()
    runtime = _rust_test_runtime(monkeypatch, writer, _rust_test_slaves(2))
    session = runtime.session_id
    try:
        runtime._next_process_data_at = float("inf")
        with pytest.raises(bridge.StaleMasterSession):
            runtime.dispatch("set_curve", {"revision": 3, "variables": []}, session_id=session - 1)
        runtime._apply_worker_events([
            WorkerEvent("curve_batch", {"rows": "00"}, session - 1),
            WorkerEvent("curve_batch", {"rows": "01"}, session),
            WorkerEvent("curve_batch", {"rows": "02"}, session),
            WorkerEvent("cycle_fault", {"reason": "al_state", "positions": [2]}, session),
        ])
        emitted = [(kind, data, sid) for (kind, data), sid in zip(writer.events, writer.event_sessions)
                   if kind in {"curve_batch", "cycle_fault"}]
        assert emitted[:2] == [("curve_batch", {"rows": "01"}, session), ("curve_batch", {"rows": "02"}, session)]
        assert [kind for kind, _, _ in emitted] == ["curve_batch", "curve_batch", "cycle_fault"]
    finally:
        runtime.shutdown()


def test_export_curve_uses_bom_and_never_overwrites(monkeypatch, tmp_path) -> None:
    runtime = _rust_test_runtime(monkeypatch, RecordingWriter(), _rust_test_slaves())
    try:
        params = {"directory": str(tmp_path), "csv": "时间,值\r\n00:00:00.000,1\r\n"}
        first = runtime.dispatch("export_curve", params)["path"]
        second = runtime.dispatch("export_curve", {**params, "csv": "时间\r\n"})["path"]
        assert first != second
        assert len(list(tmp_path.glob("BenchCAT-曲线-*.csv"))) == 2
        with open(first, "rb") as stream:
            assert stream.read() == params["csv"].encode("utf-8-sig")
    finally:
        runtime.shutdown()


def test_rust_bridge_tags_process_data_with_each_cycle_run(monkeypatch) -> None:
    writer = RecordingWriter()
    runtime = _rust_test_runtime(monkeypatch, writer, _rust_test_slaves(2))
    session = runtime.session_id
    data = ProcessDataSnapshot((), (), 0, 0, 1, 0, 0, 0, 0.0)
    process_data = WorkerEvent("process_data", data, session)
    try:
        runtime._apply_worker_events([
            WorkerEvent("cycle_members", {"positions": [1, 2]}, session),
            process_data,
        ])
        first_run = runtime.snapshot()["cycle_run_id"]
        assert first_run is not None
        assert writer.events[-1][1].cycle_run_id == first_run

        runtime._apply_worker_events([WorkerEvent("cycle_members", {"positions": [2]}, session)])
        assert runtime.snapshot()["cycle_run_id"] == first_run

        runtime._apply_worker_events([WorkerEvent("cycle_stopped", [], session), process_data])
        assert runtime.snapshot()["cycle_run_id"] is None
        assert writer.events[-1][0] == "cycle_stopped"

        runtime._apply_worker_events([
            WorkerEvent("cycle_members", {"positions": [2]}, session),
            process_data,
        ])
        second_run = runtime.snapshot()["cycle_run_id"]
        assert runtime.session_id == session
        assert second_run != first_run
        assert writer.events[-1][0] == "process_data"
        assert writer.events[-1][1].cycle_run_id == second_run
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("method", ["eeprom_flash", "eeprom_restore"])
def test_eeprom_reset_rejects_other_cyclic_stations_before_write(monkeypatch, method):
    runtime = _rust_test_runtime(monkeypatch, RecordingWriter(), _rust_test_slaves(3))
    runtime._apply_worker_events([
        WorkerEvent("cycle_members", {"period_ms": 10, "positions": [3, 1]}, runtime.session_id),
    ])
    try:
        # Only the rejected command must stay silent; closing the runtime still leaves OP.
        with monkeypatch.context() as patch, pytest.raises(bridge.BridgePreconditionError) as caught:
            patch.setattr(runtime, "_submit", lambda *args, **kwargs: pytest.fail("Unexpected hardware request"))
            runtime.dispatch(method, {"position": 2, "auto_reset": True})
        error = _structured_error(
            caught.value, request_id=1, method=method, spec=load_command_registry().require(method),
            session_id=runtime.session_id,
        )
        assert error["operation_result"] == "failed"
        assert error["user_message"] == "从站 1、3 正在周期通信，请先停止周期通信，或关闭“烧录后复位 ESC”"
        assert runtime.snapshot()["cycle_positions"] == [1, 3]
    finally:
        runtime.shutdown()


def test_eeprom_blocks_op_without_cycle_membership(monkeypatch):
    runtime = _rust_test_runtime(monkeypatch, RecordingWriter(), _rust_test_slaves(2, EtherCatState.OP))
    try:
        assert runtime.snapshot()["cycle_positions"] == []
        for method, params in [("eeprom_flash", {"target_id": "unused"}), ("eeprom_restore", {"path": "unused"})]:
            with pytest.raises(RuntimeError, match="从站处于 OP，请先切换到 SAFEOP"):
                runtime.dispatch(method, {"position": 2, **params})
    finally:
        runtime.shutdown()


def test_rust_bridge_per_station_gates_and_rescan_gate(monkeypatch) -> None:
    writer = RecordingWriter()
    runtime = _rust_test_runtime(
        monkeypatch, writer, _rust_test_slaves(2, state=EtherCatState.SAFE_OP),
    )
    runtime._apply_worker_events([
        WorkerEvent("cycle_members", {"period_ms": 10, "positions": [2]}, runtime.session_id),
    ])
    try:
        assert runtime.cycle_running
        gates = [
            ("reconfig", {"position": 2}, "请先将该从站切换到 SAFEOP，再切换 ESC 型号。"),
            ("eeprom_read", {"position": 2}, "请先将该从站切换到 SAFEOP"),
            ("eeprom_header", {"position": 2}, "请先将该从站切换到 SAFEOP"),
            ("eeprom_capacity", {"position": 2}, "请先将该从站切换到 SAFEOP"),
            ("eeprom_backup", {"position": 2, "directory": "unused"}, "请先将该从站切换到 SAFEOP"),
            ("eeprom_flash", {"position": 2, "target_id": "unused"}, "请先将该从站切换到 SAFEOP"),
            ("eeprom_restore", {"position": 2, "path": "unused"}, "请先将该从站切换到 SAFEOP"),
            ("register_reset", {"position": 1}, "请先停止周期通信，再复位 ESC"),
        ]
        for method, params, message in gates:
            with pytest.raises(RuntimeError) as caught:
                runtime.dispatch(method, params)
            assert str(caught.value) == message
        with pytest.raises(RuntimeError) as caught:
            runtime.dispatch("scan", {})
        assert str(caught.value) == "请先将处于 OP 的从站切换到 SAFEOP，再重新扫描。"

        calls: list[tuple[str, tuple[Any, ...]]] = []

        def fake_submit(operation, *args, **kwargs):
            calls.append((operation, args))
            return list(runtime.slaves)

        monkeypatch.setattr(runtime, "_submit", fake_submit)
        runtime.dispatch("clear_error", {"position": 2})
        assert calls == [("clear_error", (2, 9_000_000))]
    finally:
        runtime.shutdown()


def test_rust_bridge_repairs_other_station_while_cycle_member_runs(monkeypatch) -> None:
    writer = RecordingWriter()
    runtime = _rust_test_runtime(
        monkeypatch, writer, _rust_test_slaves(2, state=EtherCatState.SAFE_OP),
    )
    runtime._apply_worker_events([
        WorkerEvent("cycle_members", {"period_ms": 10, "positions": [2]}, runtime.session_id),
    ])
    calls: list[tuple[str, tuple[Any, ...]]] = []

    def fake_submit(operation, *args, **kwargs):
        calls.append((operation, args))
        if operation == "read_states":
            return list(runtime.slaves)
        if operation == "reconfig_with_result":
            return ReconfigResult(True, EtherCatState.SAFE_OP)
        return True

    monkeypatch.setattr(runtime, "_submit", fake_submit)
    try:
        reconfigured = runtime.dispatch("reconfig", {"position": 1})
        assert reconfigured["succeeded"] is True
        assert [call[0] for call in calls if call[0] != "read_states"] == ["reconfig_with_result"]
        assert runtime._cycle_positions == {2}
        assert runtime.cycle_running
    finally:
        runtime.shutdown()


@pytest.mark.parametrize(
    ("error_type", "detail", "expected"),
    [
        (RustLayoutError, None, "从站 1：无法确认输入和输出配置，未能切换到 SAFEOP"),
        (RustLayoutError, "邮箱没有响应，读不到 PDO 分配（0x1C12:00）", "从站 1 的邮箱没有响应，读不到 PDO 分配（0x1C12）"),
        (RustLayoutError, "SM2 配置回读不符", "从站 1：SM2 配置回读不符"),
        (RustLayoutError, "FMMU1 配置回读不符", "从站 1：FMMU1 配置回读不符"),
        (RustUnsupportedLayoutError, None, "不支持从站 1 的过程数据配置"),
    ],
)
def test_rust_bridge_state_failure_maps_runtime_layout_texts(monkeypatch, error_type, detail, expected) -> None:
    writer = RecordingWriter()
    runtime = _rust_test_runtime(monkeypatch, writer, _rust_test_slaves(1))
    runtime_slaves = list(runtime.slaves)

    def fake_submit(operation, *args, **kwargs):
        if operation == "request_state":
            request = _StateRequest(args[2], time.monotonic() + 2, EtherCatState(args[1]))
            request.observed = {1: (2, 0)}
            request.begin("transition", EtherCatState(args[1]), (1,))
            cause = error_type("native layout failure")
            cause.detail = detail
            cause.position = 1
            cause.kind = "layout" if error_type is RustLayoutError else "unsupported_layout"
            raise StateRequestFailure(request, cause)
        if operation == "read_states":
            return runtime_slaves
        pytest.fail(operation)

    monkeypatch.setattr(runtime, "_submit", fake_submit)
    try:
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": 1, "state": 4})
        assert str(caught.value) == expected
        error = _structured_error(
            caught.value, request_id=1, method="request_state",
            spec=runtime.registry.require("request_state"), session_id=runtime.session_id,
        )
        assert error["code"] == "STATE_REQUEST_FAILED"
        assert error["user_message"] == expected
        assert error["operation_result"] == "failed"
    finally:
        runtime.shutdown()


def test_rust_bridge_cycle_fault_uses_approved_single_and_whole_link_texts(monkeypatch) -> None:
    writer = RecordingWriter()
    runtime = _rust_test_runtime(
        monkeypatch, writer, _rust_test_slaves(2, state=EtherCatState.OP),
    )
    runtime._apply_worker_events([
        WorkerEvent("cycle_members", {"period_ms": 10, "positions": [1, 2]}, runtime.session_id),
    ])
    single = "从站 2 已退出周期通信：没有收到返回帧，请检查连接"
    whole = "周期通信已中断，请刷新状态"
    try:
        writer.events.clear()
        runtime._apply_worker_events([
            WorkerEvent("cycle_fault", {"reason": "timeout", "positions": [2]}, runtime.session_id),
        ])
        assert writer.events[-1] == ("cycle_fault", {"message": single, "positions": [2]})
        assert runtime.master_state.snapshot().last_error == single
        assert runtime.cycle_running

        writer.events.clear()
        runtime._apply_worker_events([
            WorkerEvent("cycle_fault", {"reason": "link", "positions": []}, runtime.session_id),
        ])
        assert writer.events[-1] == ("cycle_fault", whole)
        assert runtime.master_state.snapshot().last_error == whole
        assert not runtime.cycle_running

        runtime._apply_worker_events([
            WorkerEvent("cycle_fault", {"reason": "media_disconnected", "positions": []}, runtime.session_id),
        ])
        assert writer.events[-1] == ("cycle_fault", "周期通信中断：网线断开，请检查网线和从站电源")
    finally:
        runtime.shutdown()


@pytest.mark.parametrize(("method", "code", "reason", "action"), [
    ("sdo_write", 0x06090030, "参数超出范围", "写入"),
    ("sdo_read", 0x06020000, "对象不存在", "读取"),
])
def test_sdo_abort_is_definite(method, code, reason, action):
    exc = EthercatBackend._normalize_error(RustSdoAbort(code, reason), "SDO")
    error = _structured_error(
        exc, request_id=1, method=method, spec=load_command_registry().require(method), session_id=1,
    )
    assert error["operation_result"] == "failed"
    assert error["user_message"] == f"从站拒绝{action}：{reason}（0x{code:08X}）"


@pytest.mark.parametrize("readback", [b"\x01", b"\x02", RustSdoAbort(0x06010001, "对象只写"), CommunicationError("超时")])
def test_sdo_write_readback(monkeypatch, readback):
    runtime = BridgeRuntime(RecordingWriter(), backend_factory=MockBackend)
    calls = []

    def submit(method, *args, **kwargs):
        calls.append(method)
        if method == "sdo_read":
            if isinstance(readback, Exception):
                raise readback
            return readback

    monkeypatch.setattr(runtime, "_submit", submit)
    try:
        result = runtime._dispatch_serial("sdo_write", {"position": 1, "index": 0x1600, "subindex": 0, "data": "01"})
        assert calls == ["sdo_write", "sdo_read"]
        if isinstance(readback, Exception):
            assert result["verified"] is None and result["readback"] is None
            assert result["read_detail"] == str(readback)
            if isinstance(readback, RustSdoAbort):
                assert result["read_error"] == "从站拒绝读取：对象只写（0x06010001）"
        else:
            assert result["readback"] == readback and result["verified"] == (readback == b"\x01")
    finally:
        runtime.shutdown()


def test_not_sent_is_known_failure_and_unconfirmed_stays_unknown() -> None:
    spec = load_command_registry().require("sdo_write")
    error = _structured_error(
        RustNotSent("请求排队超时，未发出"),
        request_id=1, method="sdo_write", spec=spec, session_id=1,
    )
    assert error["operation_result"] == "failed"
    assert error["user_message"] == "SDO 操作失败：请求排队超时，未发出"
    assert "无法确认" not in error["user_message"]

    wrapped = CommunicationError("写入 SDO 失败：请求排队超时，未发出")
    wrapped.__cause__ = RustNotSent("请求排队超时，未发出")
    wrapped_error = _structured_error(
        wrapped, request_id=2, method="sdo_write", spec=spec, session_id=1,
    )
    assert wrapped_error["operation_result"] == "failed"
    assert wrapped_error["user_message"] == error["user_message"]

    unconfirmed = _structured_error(
        RustUnconfirmed("write sent without a recognizable reply"),
        request_id=3, method="sdo_write", spec=spec, session_id=1,
    )
    assert unconfirmed["operation_result"] == "unknown"
    assert unconfirmed["user_message"] == "没有收到应答，请重新读取，确认是否写入"
