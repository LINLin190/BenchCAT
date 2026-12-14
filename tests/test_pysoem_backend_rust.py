from io import BytesIO

import pytest

from ethercat_debug_tool.backends import pysoem_backend
from ethercat_debug_tool.backends.passive_discovery import (
    PassiveDiscoveryError,
    PassiveMediaDisconnected,
    PassiveNoResponse,
)
from ethercat_debug_tool.backends.rust_bus import MAX_FRAME_BYTES, RustBusTransport
from ethercat_debug_tool.bridge import BridgeRuntime, ReadOnlySessionError, _structured_error
from ethercat_debug_tool.framing import encode_frame, read_frame
from ethercat_debug_tool.models import AdapterInfo, BackendMode


@pytest.mark.parametrize(
    ("kind", "exception"),
    [
        ("no_response", PassiveNoResponse),
        ("media_disconnected", PassiveMediaDisconnected),
        ("failed", PassiveDiscoveryError),
    ],
)
def test_rust_bus_translates_framed_transport_errors(monkeypatch, kind, exception):
    class Process:
        stdin = BytesIO()
        stdout = BytesIO(
            encode_frame({"id": 1, "ok": True, "result": None}, MAX_FRAME_BYTES)
            + encode_frame(
                {"id": 2, "ok": False, "error": {"kind": kind, "message": "寄存器读取失败"}},
                MAX_FRAME_BYTES,
            )
        )

        def wait(self):
            assert self.stdin.closed and self.stdout.closed

    process = Process()
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        with pytest.raises(exception, match="^寄存器读取失败$") as caught:
            channel.aprd(3, 0x0130, 2, 2000)
        assert type(caught.value) is exception
        process.stdin.seek(0)
        assert read_frame(process.stdin, MAX_FRAME_BYTES) == {
            "id": 1, "method": "open", "params": {"adapter": "adapter"},
        }
        assert read_frame(process.stdin, MAX_FRAME_BYTES) == {
            "id": 2, "method": "aprd",
            "params": {"position": 3, "ado": 0x0130, "length": 2, "timeout_us": 2000},
        }
    finally:
        channel.close()


@pytest.mark.parametrize("connect_method", ["connect", "auto_scan"])
def test_rust_session_reads_through_one_engine_and_rejects_other_hardware_commands(
    monkeypatch, tmp_path, connect_method,
):
    calls = []

    class FakeRust(RustBusTransport):
        @classmethod
        def list_adapters(cls):
            calls.append("list_adapters")
            return [AdapterInfo("adapter", "Ethernet")]

        def open(self):
            calls.append("open")

        def close(self):
            calls.append("close")

        def brd(self, address, length):
            calls.append("brd")
            return bytes(length), 1

        @staticmethod
        def value(address, length):
            return {0: 0x11, 0x0130: 2}.get(address, 0).to_bytes(length, "little")

        def aprd(self, position, address, length, timeout_us=None):
            calls.append("aprd")
            return self.value(address, length), 1

        def read_many(self, command, adp, requests, timeout_us=2000):
            calls.append("read_many")
            return [(self.value(address, length), 1) for address, length in requests]

        def eeprom_read(self, position, start_word, word_count):
            calls.append("eeprom_read")
            return b"\xff" * (word_count * 2)

    class Writer:
        def event(self, *_args, **_kwargs):
            pass

    def forbid_python(*_args, **_kwargs):
        pytest.fail("Rust session opened a Python bus engine")

    monkeypatch.setenv("BENCHCAT_BUS_ENGINE", "rust")
    monkeypatch.setattr(pysoem_backend, "RustBusTransport", FakeRust)
    monkeypatch.setattr(pysoem_backend, "NpcapEthercatTransport", forbid_python)
    monkeypatch.setattr(pysoem_backend.PysoemBackend, "_load", forbid_python)
    monkeypatch.setattr(BridgeRuntime, "_idle_monitor_loop", lambda self: None)
    runtime = BridgeRuntime(Writer(), BackendMode.REAL, audit_path=tmp_path / "audit.jsonl")
    try:
        assert runtime.dispatch("enumerate_adapters", {})[0].name == "adapter"
        assert runtime.dispatch(connect_method, {"adapter": "adapter"})["connected"]
        monkeypatch.delenv("BENCHCAT_BUS_ENGINE")
        assert runtime.dispatch("enumerate_adapters", {})[0].name == "adapter"
        assert len(runtime.dispatch("scan", {})) == 1
        assert int(runtime.dispatch("read_states", {})[0].state) == 2
        params = {"position": 1, "address": 0x0130, "size": 2}
        assert runtime.dispatch("register_read", params).data == b"\x02\x00"
        assert runtime.dispatch("register_raw_read", params).wkc == 1
        definition = runtime.dispatch("register_definition", params)
        request = {**params, "definition_id": definition["definition_id"]}
        for method in ("register_snapshot", "register_watch"):
            result = runtime.dispatch(method, {"position": 1, "request_id": method, "requests": [request]})
            assert result["values"][0].wkc == 1
        runtime._probe_idle_bus()
        assert calls[-1] == "read_many"

        allowed = {
            "enumerate_adapters", "auto_scan", "connect", "disconnect", "scan", "read_states",
            "register_read", "register_raw_read", "register_snapshot", "register_watch",
        }
        before = list(calls)
        for method, spec in runtime.registry.commands.items():
            if spec.lane == "hardware" and method not in allowed:
                with pytest.raises(ReadOnlySessionError) as caught:
                    runtime.dispatch(method, {})
                error = _structured_error(
                    caught.value, request_id=1, method=method, spec=spec, session_id=runtime.session_id,
                )
                assert error["user_message"] == "当前为只读会话，不支持此操作，请断开后用原引擎重新连接"
                assert error["operation_result"] == "failed"
        assert calls == before
        assert runtime.dispatch("disconnect", {}) == {"connected": False}
        assert calls[-1] == "close"
        assert runtime.dispatch("switch_mode", {"mode": "demo"}) == {"mode": "demo"}
    finally:
        runtime.shutdown()
