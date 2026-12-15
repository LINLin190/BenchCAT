from __future__ import annotations

import io
import json
import sys
import threading
import time
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from ethercat_debug_tool import bridge
from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.backends.base import CommunicationError
from ethercat_debug_tool.backends.pysoem_backend import (
    AlControlWriteError,
    BusInitializationRequired,
    PysoemBackend,
    ReconfigResult,
    StateReadFailure,
    StateRegisterReadError,
    StateRequestFailure,
    StateTransitionTimeoutError,
    TopologyChangedError,
    _StateRequest,
)
from ethercat_debug_tool.backends.rust_bus import (
    RustLayoutError,
    RustNotSent,
    RustStationAddressError,
    RustUnconfirmed,
    RustUnsupportedLayoutError,
)
from ethercat_debug_tool.bridge import (
    BridgeRuntime,
    EepromExclusiveError,
    StateRequestDisplayError,
    _handle_request,
    _json_value,
    _ordered_adapters,
    _scan_adapter,
    _structured_error,
)
from ethercat_debug_tool.command_registry import load_command_registry
from ethercat_debug_tool.framing import FrameError, read_frame, write_frame
from ethercat_debug_tool.infrastructure.audit import AuditLogger
from ethercat_debug_tool.models import (
    AdapterInfo,
    BackendMode,
    EtherCatState,
    SlaveIdentity,
    SlaveInfo,
)
from ethercat_debug_tool.services.register_service import ResetService
from ethercat_debug_tool.worker.ethercat_worker import Priority, WorkerEvent, _WindowsCycleWait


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
    def __init__(self, slave_adapter: str | None) -> None:
        self.connected = False
        self.current = ""
        self.slave_adapter = slave_adapter
        self.calls: list[str] = []

    def enumerate_adapters(self) -> list[AdapterInfo]:
        return [
            AdapterInfo("adapter-a", "Adapter A"),
            AdapterInfo("adapter-b", "Adapter B"),
            AdapterInfo("adapter-c", "Adapter C"),
        ]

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


def test_auto_scan_prioritizes_preferred_adapter_and_stops_on_first_slave() -> None:
    backend = MultiAdapterBackend("adapter-c")

    attempts = []
    selected = ""
    slaves: list[str] = []
    for item in _ordered_adapters(backend.enumerate_adapters(), "adapter-b"):
        attempt, slaves = _scan_adapter(backend, item.name)
        attempts.append(attempt)
        if slaves:
            selected = item.name
            break

    assert selected == "adapter-c"
    assert slaves == ["slave"]
    assert all(attempt["elapsed_ms"] >= 0 for attempt in attempts)
    assert backend.calls == [
        "connect:adapter-b",
        "scan:adapter-b",
        "disconnect:adapter-b",
        "connect:adapter-a",
        "scan:adapter-a",
        "disconnect:adapter-a",
        "connect:adapter-c",
        "scan:adapter-c",
    ]


def test_auto_scan_prioritizes_physical_ethernet_before_virtual_adapters() -> None:
    class OrderedBackend(MultiAdapterBackend):
        def enumerate_adapters(self) -> list[AdapterInfo]:
            return [
                AdapterInfo("wifi", "Qualcomm Wireless Adapter"),
                AdapterInfo("ethernet", "Realtek PCIe GbE Family Controller"),
                AdapterInfo("vm", "VMware Virtual Ethernet Adapter"),
            ]

    backend = OrderedBackend("ethernet")

    ordered = _ordered_adapters(backend.enumerate_adapters())
    attempt, slaves = _scan_adapter(backend, ordered[0].name)

    assert ordered[0].name == "ethernet"
    assert attempt["slave_count"] == 1
    assert slaves == ["slave"]
    assert backend.calls == ["connect:ethernet", "scan:ethernet"]


def test_auto_scan_restores_preferred_selection_and_disconnects_when_empty() -> None:
    backend = MultiAdapterBackend(None)

    attempts = [
        _scan_adapter(backend, item.name)[0]
        for item in _ordered_adapters(backend.enumerate_adapters(), "adapter-b")
    ]

    assert attempts[0]["adapter"] == "adapter-b"
    assert all(attempt["slave_count"] == 0 for attempt in attempts)
    assert backend.connected is False


def test_auto_scan_records_adapter_timeout_before_faulting_worker(monkeypatch, tmp_path) -> None:
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl")

    def submit(operation, *args, **kwargs):
        if operation == "enumerate_adapters":
            return [AdapterInfo("ethernet", "Realtek PCIe GbE Family Controller")]
        raise TimeoutError("simulated native timeout")

    monkeypatch.setattr(runtime, "_submit", submit)
    try:
        with pytest.raises(TimeoutError, match="Realtek PCIe GbE Family Controller"):
            runtime.dispatch("auto_scan", {})
        timeout_events = [payload for kind, payload in writer.events if kind == "auto_scan_attempt"]
        assert timeout_events[-1]["adapter"] == "ethernet"
        assert timeout_events[-1]["timed_out"] is True
        assert timeout_events[-1]["state"] == "timed_out"
    finally:
        runtime.shutdown()


def test_bridge_demo_core_commands(tmp_path) -> None:
    writer = RecordingWriter()
    audit_path = tmp_path / "audit.jsonl"
    runtime = BridgeRuntime(writer, BackendMode.DEMO, audit_path=audit_path)  # type: ignore[arg-type]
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
        assert serializable["mode"] == "demo"
        assert serializable["slaves"][0]["state"] == 1
        audit = [json.loads(line) for line in audit_path.read_text(encoding="utf-8").splitlines()]
        assert audit[-1]["level"] == "AUDIT"
        assert audit[-1]["action"] == "register_write"
        assert audit[-1]["outcome"] == "succeeded"
    finally:
        runtime.shutdown()


def test_command_response_atomically_carries_new_session_and_snapshot(tmp_path) -> None:
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl")
    protocol = load_command_registry().protocol_version
    try:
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
        RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl"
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
        RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl"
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
    runtime = BridgeRuntime(writer, BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("connect", {"adapter": "demo0"})
        stale_session = runtime.session_id
        runtime.dispatch("scan", {})
        writer.events.clear()
        writer.event_sessions.clear()

        runtime.worker._events.put(WorkerEvent("slaves_changed", (), stale_session))
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline and runtime.worker._events.qsize():
            time.sleep(0.01)

        snapshot = runtime.snapshot()
        assert snapshot["phase"] == "bus_scanned"
        assert len(snapshot["slaves"]) == 3
        assert not any(kind == "slaves_changed" for kind, _payload in writer.events)
    finally:
        runtime.shutdown()


def test_failed_safe_cycle_stop_faults_generation_instead_of_claiming_disconnect(tmp_path) -> None:
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("connect", {"adapter": "demo0"})
        runtime.dispatch("scan", {})
        runtime.dispatch("start_cycle", {"period_ms": 10})
        backend = runtime.worker._backend
        assert backend is not None
        original_request_state = backend.request_state

        def failed_safe_state(position: int | None, state: Any, timeout_us: int) -> list[Any]:
            if state.value == 4:
                raise RuntimeError("SAFE-OP rejected")
            return original_request_state(position, state, timeout_us)

        backend.request_state = failed_safe_state  # type: ignore[method-assign]
        with pytest.raises(RuntimeError, match="SAFE-OP rejected"):
            runtime.dispatch("stop_cycle", {})

        snapshot = runtime.snapshot()
        assert snapshot["phase"] == "faulted"
        assert snapshot["connected"] is False
        assert snapshot["cycle_running"] is False
        assert any(kind == "worker_stalled" for kind, _payload in writer.events)
    finally:
        runtime.shutdown()


def test_state_read_failure_during_cycle_does_not_claim_cycle_stopped(tmp_path) -> None:
    runtime = BridgeRuntime(
        RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl"
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("connect", {"adapter": "demo0"})
        runtime.dispatch("scan", {})
        runtime.dispatch("start_cycle", {"period_ms": 10})
        backend = runtime.worker._backend
        assert backend is not None
        original_read_states = backend.read_states

        def failed_read_states() -> list[Any]:
            raise RuntimeError("temporary state read failure")

        backend.read_states = failed_read_states  # type: ignore[method-assign]
        with pytest.raises(RuntimeError, match="temporary state read failure"):
            runtime.dispatch("read_states", {})

        snapshot = runtime.snapshot()
        assert snapshot["phase"] == "cyclic"
        assert snapshot["cycle_running"] is True
        assert snapshot["last_error"] == "temporary state read failure"
        backend.read_states = original_read_states  # type: ignore[method-assign]
        runtime.dispatch("stop_cycle", {})
    finally:
        runtime.shutdown()


def test_exception_event_payload_is_json_serializable() -> None:
    assert json.dumps(_json_value({"error": RuntimeError("link failed")})) == '{"error": "link failed"}'


def test_register_write_plan_is_invalidated_by_rescan(tmp_path) -> None:
    runtime = BridgeRuntime(
        RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl"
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

        with pytest.raises(RuntimeError, match="写入失败"):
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
    runtime = BridgeRuntime(writer, BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl")  # type: ignore[arg-type]
    started = threading.Event()
    release = threading.Event()

    def blocked(_backend: object) -> None:
        started.set()
        release.wait(1)

    try:
        with pytest.raises(TimeoutError, match="Worker 操作超时"):
            runtime._submit(blocked, timeout=0.01)
        assert started.is_set()

        before = time.perf_counter()
        with pytest.raises(RuntimeError, match="请求继续堆积"):
            runtime._submit("read_states", timeout=1)
        assert time.perf_counter() - before < 0.1
    finally:
        release.set()
        runtime.shutdown()


def test_framed_protocol_survives_profile_payloads() -> None:
    registry = load_command_registry()
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, BackendMode.DEMO)  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        for profile, expected in [("ET1100", 216), ("LAN9252", 212), ("LAN9253", 296)]:
            catalog = runtime.dispatch("register_catalog", {"position": 1, "profile": profile})
            stream = io.BytesIO()
            write_frame(stream, {"type": "response", "result": catalog}, registry.max_frame_bytes)
            stream.seek(0)
            assert len(read_frame(stream, registry.max_frame_bytes)["result"]) == expected
        for index in range(100):
            profile = ("ET1100", "LAN9252", "LAN9253")[index % 3]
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
    runtime = BridgeRuntime(writer, BackendMode.DEMO)  # type: ignore[arg-type]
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
        assert len(runtime.dispatch("register_catalog", {"position": 1, "profile": "ET1100"})) == 216
        assert time.perf_counter() - before < 0.25
    finally:
        release.set()
        hardware.join(timeout=1)
        runtime.shutdown()


def test_eeprom_exclusive_rejects_other_hardware_without_waiting(monkeypatch) -> None:
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)  # type: ignore[arg-type]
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


def test_state_repairs_are_rejected_while_cycle_runs() -> None:
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        runtime.dispatch("start_cycle", {"period_ms": 10})
        for method, params in (
            ("reconfig", {"position": 1}),
            ("recover", {"position": 1}),
        ):
            with pytest.raises(RuntimeError, match="周期通信运行时"):
                runtime.dispatch(method, params)
    finally:
        if runtime.cycle_running:
            runtime.dispatch("stop_cycle", {})
        runtime.shutdown()


def test_recover_bool_success_requires_clean_actual_state(monkeypatch) -> None:
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        broken = replace(runtime.slaves[0], state=EtherCatState.INIT, al_status=0x0050)
        original_submit = runtime._submit

        def controlled_submit(operation: Any, *args: Any, **kwargs: Any) -> Any:
            if operation == "recover":
                return True
            if operation == "read_states":
                return [broken, *runtime.slaves[1:]]
            return original_submit(operation, *args, **kwargs)

        monkeypatch.setattr(runtime, "_submit", controlled_submit)
        with pytest.raises(RuntimeError, match="状态复核未通过.*0x0050"):
            runtime.dispatch("recover", {"position": 1})
    finally:
        runtime.shutdown()


def test_expired_hardware_request_never_reaches_worker() -> None:
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)  # type: ignore[arg-type]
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
        BackendMode.DEMO,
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
        assert flash.comparison.equal and flash.sii_valid and flash.semantic_valid
        assert flash.reset_sequence == (True, True, True)
        assert flash.rediscovered is True and flash.reload_verified is True

        with pytest.raises(ValueError, match="Slave 1 is not available"):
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
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl")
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


def test_sii_generate_keeps_xml_capacity_when_connected_eeprom_size_differs(tmp_path, workspace) -> None:
    runtime = BridgeRuntime(
        RecordingWriter(),
        BackendMode.DEMO,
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

    monkeypatch.setattr(bridge, "PysoemBackend", MockBackend)
    monkeypatch.setattr(MockBackend, "check_write_topology", check_write_topology, raising=False)
    runtime = BridgeRuntime(
        RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl",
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
        with pytest.raises(ValueError, match="XML Device"):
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
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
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
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        notice = "恢复 OP 需要全总线 PDO 映射，已停在 PRE-OP"
        slave = replace(runtime.slaves[0], raw_state=raw, state=EtherCatState(raw & 0x0F))

        def submit(operation, *args, **kwargs):
            if operation == "reconfig":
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
def test_queued_sdo_write_is_rejected_after_rescan(monkeypatch, include_session):
    writer = RecordingWriter()
    runtime = BridgeRuntime(writer, BackendMode.DEMO)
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
        request = {"id": 1, "protocol": runtime.registry.protocol_version, "method": "sdo_write",
                   "params": {"position": 1, "index": 0x2000, "subindex": 0, "data": "01"}}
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
        error = writer.messages[-1]["error"]
        assert error["code"] == "SESSION_CHANGED"
        assert error["user_message"] == "拓扑已更新，请重新操作"
        assert error["operation_result"] == "failed"
    finally:
        runtime.shutdown()


def test_esi_library_list_returns_all_devices(workspace) -> None:
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)  # type: ignore[arg-type]
    try:
        result = runtime.dispatch("esi_library_list", {"directory": str(workspace / "xml列表")})
        assert result["directory"] == str((workspace / "xml列表").resolve())
        assert result["entries"]
        assert all(entry["path"].lower().endswith(".xml") for entry in result["entries"])
        assert all(len(entry["config_data"]) >= 10 for entry in result["entries"])
    finally:
        runtime.shutdown()


@pytest.mark.parametrize(("params", "period"), [({}, 10), ({"cycle_period_ms": 20}, 20)])
def test_overview_all_op_starts_pdo_before_requesting_op(monkeypatch, params, period):
    operations = []
    request_state = MockBackend.request_state
    exchange = MockBackend.exchange_process_data

    def record_state(backend, position, state, timeout_us, **kwargs):
        operations.append((position, state, kwargs.get("process_data", True)))
        return request_state(backend, position, state, timeout_us, **kwargs)

    def record_exchange(backend, timeout_us):
        operations.append("pdo")
        return exchange(backend, timeout_us)

    monkeypatch.setattr(MockBackend, "request_state", record_state)
    monkeypatch.setattr(MockBackend, "exchange_process_data", record_exchange)
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        states = runtime.dispatch("request_state", {"position": 0, "state": 8, **params})
        assert [slave.state for slave in states] == [EtherCatState.OP] * 3
        assert operations[:3] == [(None, EtherCatState.SAFE_OP, False), "pdo", (None, EtherCatState.OP, True)]
        assert runtime.cycle_running and runtime.worker._cycle_period == period / 1000
        states = runtime.dispatch("request_state", {"position": 0, "state": 4})
        assert [slave.state for slave in states] == [EtherCatState.SAFE_OP] * 3
        assert not runtime.cycle_running
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("peer_state", [EtherCatState.INIT, EtherCatState.PRE_OP, EtherCatState.SAFE_OP])
def test_single_op_requires_ready_peers_and_a_current_mapping(monkeypatch, peer_state):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        runtime.dispatch("request_state", {"position": 0, "state": int(peer_state)})
        if peer_state is EtherCatState.SAFE_OP:
            runtime.dispatch("scan", {})
        else:
            runtime._submit("map_process_data")
        writes = []
        monkeypatch.setattr(MockBackend, "request_state", lambda *args, **kwargs: writes.append(args))
        with pytest.raises(BusInitializationRequired, match="请先将全部从站切换到 SAFE-OP"):
            runtime.dispatch("request_state", {"position": 2, "state": 8})
        assert not writes
        assert not runtime.cycle_running
    finally:
        runtime.shutdown()


def test_single_op_does_not_write_if_peer_state_cannot_be_verified(monkeypatch):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        runtime.dispatch("request_state", {"position": 0, "state": 4})
        writes = []

        def fail_read(backend):
            raise StateReadFailure([replace(backend._slaves[0], state_error="timeout")])

        monkeypatch.setattr(MockBackend, "read_states", fail_read)
        monkeypatch.setattr(MockBackend, "request_state", lambda *args, **kwargs: writes.append(args))
        with pytest.raises(BusInitializationRequired, match="请先将全部从站切换到 SAFE-OP"):
            runtime.dispatch("request_state", {"position": 2, "state": 8})
        assert not writes
        assert not runtime.cycle_running
    finally:
        runtime.shutdown()


def test_single_op_after_all_safe_op_and_add_target_to_running_cycle(monkeypatch):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        runtime.dispatch("request_state", {"position": 0, "state": 4})
        runtime.dispatch("scan", {})
        runtime.dispatch("request_state", {"position": 0, "state": 4})
        operations = []
        submit = runtime._submit

        def record(operation, *args, **kwargs):
            operations.append(operation)
            return submit(operation, *args, **kwargs)

        monkeypatch.setattr(runtime, "_submit", record)
        states = runtime.dispatch("request_state", {"position": 2, "state": 8, "cycle_period_ms": 4})
        assert [int(slave.state) for slave in states] == [4, 8, 4]
        assert runtime.cycle_running and operations.count("__start_cycle__") == 1
        states = runtime.dispatch("request_state", {"position": 3, "state": 8, "cycle_period_ms": 20})
        assert [int(slave.state) for slave in states] == [4, 8, 8]
        assert runtime.cycle_running and runtime.worker._cycle_period == 0.004
        assert runtime.worker._cycle_positions == {2, 3}
        assert operations.count("__start_cycle__") == 1 and "__stop_cycle__" not in operations
    finally:
        runtime.shutdown()


def test_overview_op_timeout_reports_the_slave_that_failed_before_cleanup(monkeypatch):
    request_state = MockBackend.request_state

    def fail_op(backend, position, state, timeout_us, **kwargs):
        if state is EtherCatState.OP:
            request = _StateRequest(timeout_us, time.monotonic(), state, observed={1: (8, 0), 2: (4, 0), 3: (8, 0)})
            request.begin("transition", state, (2,))
            raise StateRequestFailure(request, StateTransitionTimeoutError("native OP timeout"))
        return request_state(backend, position, state, timeout_us, **kwargs)

    monkeypatch.setattr(MockBackend, "request_state", fail_op)
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        with pytest.raises(StateRequestDisplayError) as caught:
            runtime.dispatch("request_state", {"position": 0, "state": 8})
        assert str(caught.value) == "从站 2：SAFE-OP → OP 超时，从站未响应"
        assert not runtime.cycle_running
    finally:
        runtime.shutdown()


@pytest.mark.skipif(sys.platform != "win32" or sys.getwindowsversion().build < 17134,
                    reason="Requires Windows high-resolution waitable timers")
def test_cycle_timer_wait_wakes_for_a_control_task(monkeypatch):
    waiting = threading.Event()
    wait = _WindowsCycleWait.wait

    def record_wait(timer, remaining):
        waiting.set()
        wait(timer, remaining)

    monkeypatch.setattr(_WindowsCycleWait, "wait", record_wait)
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        runtime.dispatch("start_cycle", {"period_ms": 5000})
        assert waiting.wait(1)
        runtime._submit("__stop_cycle__", priority=Priority.CONTROL, timeout=1)
        assert runtime.worker._cycle_wait is None
        assert runtime.worker._cycle_timer is None
    finally:
        runtime.shutdown()


def test_real_all_safe_op_remaps_after_scan_or_mapping_invalidation(monkeypatch):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        backend = PysoemBackend()
        backend._connected = True
        backend._passive = object()
        backend._master = SimpleNamespace(slaves=[])
        backend._slaves = [replace(slave, state=EtherCatState.SAFE_OP, raw_state=4) for slave in runtime.slaves]
        states = dict.fromkeys((1, 2, 3), 4)
        steps = []

        def initialize(**kwargs):
            steps.append("init")
            backend._master.slaves = [object()] * 3
            states.update(dict.fromkeys(states, 2))

        def read_al(position, request):
            status = states[position], 0
            request.observed[position] = status
            return status

        def map_pdo(**kwargs):
            steps.append("map")
            backend._mapped = True
            backend._mapping_attempted = True

        def write_al(position, control, *args, **kwargs):
            steps.append((position, control))
            states[position] = control

        monkeypatch.setattr(backend, "_config_init", initialize)
        monkeypatch.setattr(backend, "_read_passive_register", lambda *args, **kwargs: 0)
        monkeypatch.setattr(backend, "_read_al", read_al)
        monkeypatch.setattr(backend, "_wait_al_control_ready", lambda *args, **kwargs: None)
        monkeypatch.setattr(backend, "map_process_data", map_pdo)
        monkeypatch.setattr(backend, "_write_al_control", write_al)
        monkeypatch.setattr(backend, "read_states", lambda **kwargs: backend._slaves)
        submit = runtime._submit
        monkeypatch.setattr(runtime, "_submit", lambda operation, *args, **kwargs: (
            backend.request_state(*args, process_data=kwargs["process_data"])
            if operation == "request_state" else submit(operation, *args, **kwargs)
        ))
        for _ in range(2):
            backend._mapped = False
            steps.clear()
            runtime.dispatch("request_state", {"position": 0, "state": 4})
            assert steps == ["init", "map", (1, 4), (2, 4), (3, 4)]
            assert backend.pdo_mapped
        steps.clear()
        runtime.dispatch("request_state", {"position": 0, "state": 4})
        assert not steps
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("al_code", [0, 0x0011])
def test_state_request_failure_reports_al_error_without_raw_transport_detail(monkeypatch, al_code):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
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
        assert "SAFE-OP" in message
        assert "AL 状态 0x0001" not in message
        assert "APWR" not in message and "WKC" not in message
        if al_code:
            assert "AL 错误码 0x0011" in message
            assert "无法确认请求结果" not in message
        else:
            assert "AL 错误码" not in message
            assert message == "从站 1：SAFE-OP 请求未完成；无法确认请求结果"
    finally:
        runtime.shutdown()


def test_state_request_timeout_uses_actual_wait_and_transition(monkeypatch):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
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
        assert str(caught.value) == "从站 1：INIT → PRE-OP 超时，从站未响应"
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("phase,cause,requested,step,current,expected", [
    ("transition", StateTransitionTimeoutError("pending PDI"), 4, 2, 1,
     "从站 1：INIT → SAFE-OP 超时，从站未响应"),
    ("transition", StateTransitionTimeoutError("target state not reached"), 4, 4, 2,
     "从站 1：PRE-OP → SAFE-OP 超时，从站未响应"),
    ("pdo_mapping", StateTransitionTimeoutError("mapping deadline reached"), 4, 4, 2,
     "从站 1：PRE-OP → SAFE-OP 超时"),
    ("initialization", StateTransitionTimeoutError("initialization deadline reached"), 4, 2, 1,
     "从站 1：INIT → SAFE-OP 超时"),
    ("transition", StateTransitionTimeoutError("pending PDI"), 2, 2, 1,
     "从站 1：INIT → PRE-OP 超时，从站未响应"),
    ("initialization", RuntimeError("native initialization failed"), 4, 2, 1,
     "从站 1：SAFE-OP 请求未完成；当前为 INIT"),
    ("pdo_mapping", RuntimeError("config_map failed"), 4, 4, 2,
     "从站 1：SAFE-OP 请求未完成；当前为 PRE-OP"),
    ("transition", StateRegisterReadError("APRD WKC=0"), 2, 2, 1,
     "从站 1：PRE-OP 请求未完成；当前为 INIT"),
    ("refresh", RuntimeError("state read failed"), 2, 2, 2,
     "从站 1：PRE-OP 请求未完成；当前为 PRE-OP"),
])
def test_manual_state_failure_reports_actual_stage(monkeypatch, phase, cause, requested, step, current, expected):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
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
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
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
        assert "AL 错误码 0x0016" not in str(caught.value)
        if refresh_fails:
            assert str(caught.value) == "从站 1：PRE-OP 请求未完成；无法读取从站状态"
            assert runtime.slaves[0].state_error_kind == "read_failed"
    finally:
        runtime.shutdown()


def test_manual_state_request_keeps_worker_failure_as_service_error(monkeypatch):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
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
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO)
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
        expected = f"从站 1：SAFE-OP 请求未完成；当前为未知状态({state_nibble})"
        if al_code:
            expected += "；AL 错误码 0x1600（未知状态码）"
        assert error["user_message"] == expected
        assert "网络" not in error["user_message"] and "供电" not in error["user_message"]
        assert error["code"] == "STATE_REQUEST_FAILED" and error["category"] == "configuration"
        assert error["operation_result"] == "failed" and error["details"]["phase"] == "pdo_mapping"
        assert runtime.slaves[0] == invalid
        assert runtime.slaves[1:] == initial[1:]
    finally:
        runtime.shutdown()



@pytest.mark.parametrize("method", ["eeprom_flash", "eeprom_restore"])
def test_eeprom_auto_reset_requires_rescan(tmp_path, method):
    runtime = BridgeRuntime(
        RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl",
        rediscovery_timeout_s=0,
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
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
        assert snapshot["phase"] == "adapter_open"
        assert snapshot["slaves"] == []
        assert snapshot["last_error"] == "ESC 已复位，需要重新扫描总线"
    finally:
        runtime.shutdown()


def test_register_reset_failure_still_invalidates_topology(tmp_path, monkeypatch):
    runtime = BridgeRuntime(
        RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl",
    )  # type: ignore[arg-type]
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        session_before = runtime.session_id

        def fail_reset(*_args, **_kwargs):
            raise RuntimeError("RES write failed")

        monkeypatch.setattr(ResetService, "reset_ecat", fail_reset)
        with pytest.raises(RuntimeError, match="RES write failed"):
            runtime.dispatch("register_reset", {"position": 1})
        snapshot = runtime.snapshot()
        assert snapshot["session_id"] != session_before
        assert snapshot["phase"] == "adapter_open"
        assert snapshot["slaves"] == []
        assert snapshot["last_error"] == "ESC 已复位，需要重新扫描总线"
    finally:
        runtime.shutdown()


def test_bin_target_is_frozen_and_writes_over_changed_old_sii(tmp_path):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl")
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
        assert result["success"] and result["result"].semantic_valid is None
        assert result["result"].reset_sequence is None
        assert result["result"].bytes_read_back == 3
        actual = runtime._submit(lambda backend: bytes(backend._eeprom[0][:4]))
        assert actual == raw + b"\xff"
        read = runtime.dispatch("eeprom_read", {"position": 1, "target_id": target["target_id"], "capacity": 4})
        assert read["data"] == actual and read["comparison"].equal
        short = runtime.dispatch("eeprom_read", {"position": 1, "target_id": target["target_id"], "capacity": 2})
        assert not short["comparison"].equal
        with pytest.raises(RuntimeError, match="已变化"):
            runtime.dispatch("eeprom_flash", {"position": 2, "target_id": target["target_id"]})
        runtime.dispatch("scan", {})
        with pytest.raises(RuntimeError, match="已变化"):
            runtime.dispatch("eeprom_flash", {"position": 1, "target_id": target["target_id"]})
    finally:
        runtime.shutdown()


def test_bin_library_accepts_raw_images_and_rejects_empty_files(tmp_path):
    runtime = BridgeRuntime(RecordingWriter(), BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl")
    try:
        (tmp_path / "raw.BIN").write_bytes(b"\xff")
        (tmp_path / "empty.bin").write_bytes(b"")
        result = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})
        assert len(result["entries"]) == 1 and len(result["errors"]) == 1
        entry = result["entries"][0]
        assert entry["ordinal"] == -1 and entry["byte_size"] == 1
        with pytest.raises(ValueError, match="不能为空"):
            runtime.dispatch("eeprom_bin_load", {"path": str(tmp_path / "empty.bin")})
    finally:
        runtime.shutdown()


def test_confirmed_register_write_mismatch_is_failed_instead_of_unknown():
    from ethercat_debug_tool.bridge import RegisterWriteVerificationError

    error = _structured_error(
        RegisterWriteVerificationError("写入值与回读值不一致"), request_id=1,
        method="register_execute_write", spec=load_command_registry().require("register_execute_write"), session_id=1,
    )
    assert error["code"] == "REGISTER_WRITE_MISMATCH"
    assert error["operation_result"] == "failed"
    assert error["category"] == "verification"
    assert error["user_message"] == "写入值与回读值不一致"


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
    runtime = BridgeRuntime(writer, BackendMode.REAL, audit_path=None)
    runtime.master_state.connect_succeeded("adapter")
    runtime.master_state.scan_succeeded(slaves)
    runtime._rust_session = True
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
        assert calls[-1][2]["process_data"] is False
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
        assert all(call[0] != "stop_cycle" for call in calls)

        calls.clear()
        runtime.dispatch("request_state", {"position": 2, "state": 8, "cycle_period_ms": 4})
        assert calls[-1][2]["cycle_period_ms"] == 4
        with pytest.raises(ValueError, match="cycle_period_ms"):
            runtime.dispatch("request_state", {"position": 1, "state": 4, "cycle_period_ms": 7})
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
            "从站 1：SAFE-OP → OP 超时，从站未响应；从站 3：SAFE-OP → OP 超时，从站未响应"
        )
        assert caught.value.details["positions"] == [1, 3]
        assert runtime.slaves[1].state is EtherCatState.OP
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
        assert [(call[1][0], call[1][1]) for call in calls if call[0] == "request_state"] == [
            (2, EtherCatState.SAFE_OP), (3, EtherCatState.SAFE_OP),
        ]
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
            ("recover", {"position": 2}, "请先将该从站切换到 SAFE-OP，再执行故障恢复。"),
            ("reconfig", {"position": 2}, "请先将该从站切换到 SAFE-OP，再切换 ESC 型号。"),
            ("eeprom_read", {"position": 2}, "请先将该从站切换到 SAFE-OP"),
            ("eeprom_header", {"position": 2}, "请先将该从站切换到 SAFE-OP"),
            ("eeprom_capacity", {"position": 2}, "请先将该从站切换到 SAFE-OP"),
            ("eeprom_backup", {"position": 2, "directory": "unused"}, "请先将该从站切换到 SAFE-OP"),
            ("eeprom_flash", {"position": 2, "target_id": "unused"}, "请先将该从站切换到 SAFE-OP"),
            ("eeprom_restore", {"position": 2, "path": "unused"}, "请先将该从站切换到 SAFE-OP"),
            ("register_reset", {"position": 2}, "请先将该从站切换到 SAFE-OP"),
        ]
        for method, params, message in gates:
            with pytest.raises(RuntimeError) as caught:
                runtime.dispatch(method, params)
            assert str(caught.value) == message
        with pytest.raises(RuntimeError) as caught:
            runtime.dispatch("scan", {})
        assert str(caught.value) == "请先将处于 OP 的从站切换到 SAFE-OP，再重新扫描。"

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
        recovered = runtime.dispatch("recover", {"position": 1})
        assert recovered["succeeded"] is True
        reconfigured = runtime.dispatch("reconfig", {"position": 1})
        assert reconfigured["succeeded"] is True
        assert [call[0] for call in calls if call[0] != "read_states"] == [
            "recover", "reconfig_with_result",
        ]
        assert runtime._cycle_positions == {2}
        assert runtime.cycle_running
    finally:
        runtime.shutdown()


@pytest.mark.parametrize(
    ("error_type", "expected"),
    [
        (RustLayoutError, "从站 1：无法确认输入和输出配置，未能切换到 SAFE-OP。"),
        (RustUnsupportedLayoutError, "从站 1 的过程数据配置暂不受支持。"),
    ],
)
def test_rust_bridge_state_failure_maps_runtime_layout_texts(monkeypatch, error_type, expected) -> None:
    writer = RecordingWriter()
    runtime = _rust_test_runtime(monkeypatch, writer, _rust_test_slaves(1))
    runtime_slaves = list(runtime.slaves)

    def fake_submit(operation, *args, **kwargs):
        if operation == "request_state":
            request = _StateRequest(args[2], time.monotonic() + 2, EtherCatState(args[1]))
            request.observed = {1: (2, 0)}
            request.begin("transition", EtherCatState(args[1]), (1,))
            cause = error_type("native layout failure")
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
    single = "从站 2 的周期通信已中断，其他从站继续运行。请刷新从站状态后再操作。"
    whole = "周期通信已中断，无法继续交换数据。请刷新从站状态后再操作。"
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
    finally:
        runtime.shutdown()


def test_not_sent_is_known_failure_and_unconfirmed_stays_unknown() -> None:
    spec = load_command_registry().require("sdo_write")
    error = _structured_error(
        RustNotSent("EtherCAT request expired before transmission"),
        request_id=1, method="sdo_write", spec=spec, session_id=1,
    )
    assert error["operation_result"] == "failed"
    assert error["user_message"] == "SDO 操作未完成。请查看错误详情和当前操作条件。"
    assert "无法确认" not in error["user_message"]

    wrapped = CommunicationError("SDO write failed: EtherCAT request expired before transmission")
    wrapped.__cause__ = RustNotSent("EtherCAT request expired before transmission")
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
    assert "无法确认" in unconfirmed["user_message"]
