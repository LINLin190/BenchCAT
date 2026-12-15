import os
import struct
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from ethercat_debug_tool.backends import pysoem_backend
from ethercat_debug_tool.backends.passive_discovery import (
    PassiveDiscoveryError,
    PassiveMediaDisconnected,
    PassiveNoResponse,
)
from ethercat_debug_tool.backends.base import CommunicationError, TopologyChangedError
from ethercat_debug_tool.backends.rust_bus import (
    MAX_FRAME_BYTES,
    RustBusTransport,
    RustNotSent,
    RustStationAddressError,
    RustUnconfirmed,
)
from ethercat_debug_tool.bridge import BridgeRuntime, RustSessionError, _json_value, _structured_error
from ethercat_debug_tool.framing import read_frame, write_frame
from ethercat_debug_tool.models import (
    AdapterInfo,
    BackendMode,
    EtherCatState,
    ObjectDictionaryEntry,
    SlaveIdentity,
    SlaveInfo,
)
from ethercat_debug_tool.sii.parser import crc8


class FramedProcess:
    def __init__(self, run):
        request_r, request_w = os.pipe()
        response_r, response_w = os.pipe()
        self.stdin = os.fdopen(request_w, "wb", buffering=0)
        self.stdout = os.fdopen(response_r, "rb", buffering=0)
        self.seen = []

        def serve():
            with os.fdopen(request_r, "rb", buffering=0) as requests, os.fdopen(response_w, "wb", buffering=0) as responses:
                def receive():
                    request = read_frame(requests, MAX_FRAME_BYTES)
                    self.seen.append(request)
                    return request

                run(receive, lambda message: write_frame(responses, message, MAX_FRAME_BYTES))

        self.server = threading.Thread(target=serve)
        self.server.start()

    @classmethod
    def scripted(cls, *responses):
        def run(receive, send):
            for response in responses:
                send({"id": receive()["id"], **response})

        return cls(run)

    def wait(self):
        self.server.join()
        assert self.stdin.closed and self.stdout.closed


class FakeRustBus(RustBusTransport):
    def invalidate_topology(self):
        pass

    def build_topology(self, fingerprints):
        pass

    def check_write_topology(self, position):
        pass

    def station_read(self, position, address, length, timeout_us=None):
        return self.aprd(position, address, length, timeout_us)

    def station_read_many(self, position, requests, timeout_us):
        return self.read_many(0x01, 1 - position, requests, timeout_us)


@pytest.mark.parametrize(
    ("kind", "exception"),
    [
        ("no_response", PassiveNoResponse),
        ("not_sent", RustNotSent),
        ("unconfirmed", RustUnconfirmed),
        ("media_disconnected", PassiveMediaDisconnected),
        ("station_address", RustStationAddressError),
        ("failed", PassiveDiscoveryError),
    ],
)
def test_rust_bus_translates_framed_transport_errors(monkeypatch, kind, exception):
    process = FramedProcess.scripted(
        {"ok": True, "result": None},
        {"ok": False, "error": {"kind": kind, "message": "寄存器读取失败"}},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        with pytest.raises(exception, match="^寄存器读取失败$") as caught:
            channel.aprd(3, 0x0130, 2, 2000)
        assert type(caught.value) is exception
        assert process.seen[0] == {
            "id": 1, "method": "open", "params": {"adapter": "adapter"},
        }
        assert process.seen[1] == {
            "id": 2, "method": "aprd",
            "params": {"position": 3, "ado": 0x0130, "length": 2, "timeout_us": 2000},
        }
    finally:
        channel.close()


def test_rust_bus_forwards_brd_timeout(monkeypatch):
    process = FramedProcess.scripted({"ok": True, "result": None}, {"ok": True, "result": ["1100", 1]})
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        assert channel.brd(0, 2, 60_000) == (b"\x11\x00", 1)
        assert process.seen[0] == {
            "id": 1, "method": "open", "params": {"adapter": "adapter"},
        }
        assert process.seen[1] == {
            "id": 2, "method": "brd",
            "params": {"ado": 0, "length": 2, "timeout_us": 60_000},
        }
    finally:
        channel.close()


def test_rust_bus_routes_topology_and_positional_reads_over_ipc(monkeypatch):
    process = FramedProcess.scripted(
        *({"ok": True, "result": None} for _ in range(3)),
        {"ok": True, "result": ["0200", 1]},
        {"ok": True, "result": [["0200", 1]]},
        {"ok": True, "result": None},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        channel.invalidate_topology()
        channel.build_topology([{0: b"\x11\0", 0x0010: b"\x03\x10"}])
        assert channel.station_read(1, 0x0130, 2, 2000) == (b"\x02\0", 1)
        assert channel.station_read_many(1, [(0x0130, 2)], 3000) == [(b"\x02\0", 1)]
        channel.check_write_topology(1)
        assert [(entry["method"], entry["params"]) for entry in process.seen[1:]] == [
            ("invalidate_topology", {}),
            ("build_topology", {"fingerprints": [[[0, "1100"], [0x0010, "0310"]]]}),
            ("station_read", {"position": 1, "ado": 0x0130, "length": 2, "timeout_us": 2000}),
            ("station_read_many", {"position": 1, "requests": [[0x0130, 2]], "timeout_us": 3000}),
            ("check_write_topology", {"position": 1}),
        ]
    finally:
        channel.close()


@pytest.mark.parametrize("restart", [False, True])
def test_rust_bus_dispatches_out_of_order_responses_and_clears_faulted_cycle(monkeypatch, restart):
    reading = threading.Event()

    def run(receive, send):
        send({"id": receive()["id"], "ok": True, "result": None})
        read = receive()
        reading.set()
        stop = receive()
        assert stop["method"] == "cycle_stop"
        send({"event": "process_data", "data": {"cycle_count": 25}})
        send({"event": "cycle_fault", "data": {"reason": "timeout", "positions": []}})
        if restart:
            send({"event": "process_data", "data": {"cycle_count": 1}})
            send({"event": "process_data", "data": {"cycle_count": 25}})
        send({"id": stop["id"], "ok": True, "result": None})
        send({"id": read["id"], "ok": True, "result": ["1100", 1]})

    process = FramedProcess(run)
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        with ThreadPoolExecutor(max_workers=2) as executor:
            read = executor.submit(channel.brd, 0x0130, 2)
            assert reading.wait(5)
            executor.submit(channel.cycle_stop).result(5)
            assert read.result(5) == (b"\x11\x00", 1)
        assert channel.poll_events(1) == [("cycle_fault", {"reason": "timeout", "positions": []})]
        expected = [("process_data", {"cycle_count": 25})] if restart else []
        assert channel.poll_events() == expected
        assert channel.poll_events() == []
    finally:
        channel.close()


@pytest.mark.parametrize("connect_method", ["connect", "auto_scan"])
def test_rust_session_reads_through_one_engine_and_rejects_other_hardware_commands(
    monkeypatch, tmp_path, connect_method,
):
    calls = []

    class FakeRust(FakeRustBus):
        @classmethod
        def list_adapters(cls):
            calls.append("list_adapters")
            return [AdapterInfo("adapter", "Ethernet")]

        def open(self):
            calls.append("open")

        def close(self):
            calls.append("close")

        def brd(self, address, length, timeout_us=None):
            calls.append("brd")
            return bytes(length), 1

        def invalidate_topology(self):
            calls.append("invalidate_topology")

        def build_topology(self, fingerprints):
            assert calls[-1] == "aprd"
            assert fingerprints == [{0: b"\x11\0", 0x0010: b"\0\0", 0x0140: b"\0"}]
            calls.append("build_topology")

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
        assert calls.index("invalidate_topology") < calls.index("brd") < calls.index("build_topology")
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
            "register_prepare_write", "register_execute_write", "register_raw_write", "register_reset",
            "eeprom_read", "eeprom_header", "eeprom_capacity", "eeprom_backup", "eeprom_flash",
            "eeprom_restore", "clear_error", "reconfig", "request_state",
            "sdo_read", "sdo_write", "object_dictionary", "pdo_mapping",
        }
        before = list(calls)
        for method, spec in runtime.registry.commands.items():
            if spec.lane == "hardware" and method not in allowed:
                with pytest.raises(RustSessionError) as caught:
                    runtime.dispatch(method, {})
                error = _structured_error(
                    caught.value, request_id=1, method=method, spec=spec, session_id=runtime.session_id,
                )
                assert error["user_message"] == "Rust 引擎暂不支持此操作，请断开后用原引擎重新连接"
                assert error["operation_result"] == "failed"
        assert calls == before
        assert runtime.dispatch("disconnect", {}) == {"connected": False}
        assert calls[-1] == "close"
        assert runtime.dispatch("switch_mode", {"mode": "demo"}) == {"mode": "demo"}
    finally:
        runtime.shutdown()


def test_rust_session_routes_allowed_write_commands_through_raw_channel(monkeypatch, tmp_path):
    calls = []
    apwr_calls = []
    write_calls = []
    mailbox = bytes([0, 0, 0x80, 0, 0, 0, 1, 0, 0, 0, 0x80, 0, 0, 0, 1, 0])

    class FakeRust(FakeRustBus):
        @classmethod
        def list_adapters(cls):
            calls.append("list_adapters")
            return [AdapterInfo("adapter", "Ethernet")]

        def __init__(self, adapter_name="adapter"):
            super().__init__(adapter_name)
            self.al_state = 2
            self.mailbox = mailbox
            self.mailbox_ready = True
            self.eeprom = bytearray(b"\xff" * 256)
            header = bytearray(128)
            config = bytes.fromhex("890E80CC88130000000000800000")
            header[:14] = config
            header[14] = crc8(config)
            header[0x10:0x20] = struct.pack("<IIII", 0x153, 0x1234, 1, 99)
            header[0x7C:0x80] = struct.pack("<HH", 1, 1)
            self.eeprom[:128] = header
            self.registers = {0x0012: b"\x34\x12"}

        def open(self):
            calls.append("open")

        def close(self):
            calls.append("close")

        def brd(self, address, length, timeout_us=None):
            calls.append("brd")
            return bytes(length), 1

        def value(self, address, length):
            if address == 0x0130:
                data = self.al_state.to_bytes(2, "little")
            elif address == 0x0012:
                data = self.registers[0x0012]
            elif address == 0x0800:
                data = self.mailbox if self.mailbox_ready else bytes(16)
            elif address == 0x0000:
                data = b"\x11\x00"
            else:
                data = bytes(2)
            return data[:length].ljust(length, b"\0")

        def aprd(self, position, address, length, timeout_us=None):
            calls.append("aprd")
            return self.value(address, length), 1

        def read_many(self, command, adp, requests, timeout_us=2000):
            calls.append("read_many")
            return [(self.value(address, length), 1) for address, length in requests]

        def write(self, command, adp, ado, data, timeout_us=None):
            calls.append("write")
            write_calls.append((command, adp, ado, bytes(data), timeout_us))
            if ado == 0x0012:
                self.registers[ado] = bytes(data)
            return 1

        def apwr(self, position, address, data, timeout_us=None):
            calls.append("apwr")
            apwr_calls.append((position, address, bytes(data), timeout_us))
            if address == 0x0120:
                self.al_state = int.from_bytes(data, "little") & 0x0F
            elif address == 0x0800:
                self.mailbox_ready = True
            elif address == 0x0012:
                self.registers[address] = bytes(data)

        def fp_rd(self, position, address, length):
            calls.append("fp_rd")
            return self.value(address, length)

        def fp_wr(self, position, address, data):
            calls.append("fp_wr")
            apwr_calls.append((position, address, bytes(data), None))

        def eeprom_read(self, position, start_word, word_count):
            calls.append("eeprom_read")
            start = start_word * 2
            return bytes(self.eeprom[start:start + word_count * 2])

        def eeprom_write(self, position, word_address, data):
            calls.append("eeprom_write")
            start = word_address * 2
            self.eeprom[start:start + 2] = bytes(data)

        def read_mailbox_sm_config(self, position, deadline):
            calls.append("read_mailbox_sm_config")
            return self.mailbox

        def sdo_read(self, position, index, subindex, size=0):
            calls.append(("sdo_read", position, index, subindex, size))
            return {
                (0x1000, 0): b"\x92\x01\0\0",
                (0x1C12, 0): b"\x01",
                (0x1C12, 1): b"\x00\x16",
                (0x1600, 0): b"\x01",
                (0x1600, 1): b"\x08\x00\x60\x60",
                (0x1C13, 0): b"\0",
            }[index, subindex]

        def sdo_write(self, position, index, subindex, data):
            calls.append(("sdo_write", position, index, subindex, data))

        def read_object_dictionary(self, position):
            calls.append(("object_dictionary", position))
            return [ObjectDictionaryEntry(0x1600, 1, "PDO", 7, 32, 7)]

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
        assert runtime.dispatch("connect", {"adapter": "adapter"})["connected"]
        sdo = {"position": 1, "index": 0x1000, "subindex": 0}
        with pytest.raises(CommunicationError, match="从站 1 未扫描"):
            runtime.dispatch("sdo_read", sdo)
        assert len(runtime.dispatch("scan", {})) == 1
        channel = runtime.worker._backend._passive
        assert isinstance(channel, FakeRust)

        prepared = runtime.dispatch("register_prepare_write", {
            "position": 1, "address": 0x0012, "size": 2, "data": "3412",
            "semantics": "RW", "known_register": False,
        })
        written = runtime.dispatch("register_execute_write", {"plan_id": prepared["plan_id"]})
        assert written.verified is True
        assert apwr_calls[-1] == (1, 0x0012, b"\x34\x12", 2000)

        raw_write = runtime.dispatch("register_raw_write", {
            "position": 1, "address": 0x0012, "size": 2, "data": "3412",
        })
        assert raw_write.write_wkc == 1 and raw_write.readback.data == b"\x34\x12"
        assert write_calls[-1] == (0x02, 0, 0x0012, b"\x34\x12", 2000)

        header = runtime.dispatch("eeprom_header", {"position": 1})
        assert header["size"] == 256
        assert runtime.dispatch("eeprom_capacity", {"position": 1}) == {"size": 256}
        raw = runtime.dispatch("eeprom_read", {"position": 1})
        assert raw["size"] == 256 and raw["data"][:14] == bytes.fromhex("890E80CC88130000000000800000")
        backup = runtime.dispatch("eeprom_backup", {"position": 1, "directory": str(tmp_path / "backup")})
        assert backup.binary_path.read_bytes() == raw["data"]

        target_file = tmp_path / "target.bin"
        target_file.write_bytes(b"\xAA\xBB")
        target = runtime.dispatch("eeprom_bin_load", {"path": str(target_file)})
        flashed = runtime.dispatch("eeprom_flash", {"position": 1, "target_id": target["target_id"]})
        assert flashed["success"] is True
        assert channel.eeprom[:2] == b"\xAA\xBB"
        restore_file = tmp_path / "restore.bin"
        restore_file.write_bytes(b"\xCC\xDD")
        restored = runtime.dispatch("eeprom_restore", {"position": 1, "path": str(restore_file)})
        assert restored["success"] is True
        assert channel.eeprom[:2] == b"\xCC\xDD"
        assert calls.count("eeprom_write") == 2

        channel.al_state = 0x12
        states = runtime.dispatch("clear_error", {"position": 1})
        assert int(states[0].state) == 2
        assert apwr_calls[-1][:3] == (1, 0x0120, b"\x12\x00")

        channel.al_state = 2
        before_mailbox = calls.count("read_mailbox_sm_config")
        reconfigured = runtime.dispatch("reconfig", {"position": 1})
        assert reconfigured["succeeded"] is True
        assert calls.count("read_mailbox_sm_config") == before_mailbox + 1
        assert (1, 0x0800, mailbox) in [call[:3] for call in apwr_calls]

        init_states = runtime.dispatch("request_state", {"position": 1, "state": 1})
        assert int(init_states[0].state) == 1
        with pytest.raises(CommunicationError, match="^从站 1 处于 INIT，请先将它切换到 PRE-OP$"):
            runtime.dispatch("sdo_read", sdo)
        preop_states = runtime.dispatch("request_state", {"position": 1, "state": 2})
        assert int(preop_states[0].state) == 2

        channel.al_state = 1
        channel.mailbox_ready = False
        before_config = len(apwr_calls)
        preop_states = runtime.dispatch("request_state", {"position": 1, "state": 2})
        assert int(preop_states[0].state) == 2
        assert [call[:3] for call in apwr_calls[before_config:]] == [
            (1, 0x0806, b"\0"), (1, 0x080E, b"\0"), (1, 0x0800, mailbox),
            (1, 0x0500, b"\x01"), (1, 0x0120, b"\x02\0"),
        ]
        assert runtime.dispatch("sdo_read", sdo)["data"] == b"\x92\x01\0\0"
        assert runtime.dispatch("sdo_write", {**sdo, "data": "92010000"})["verified"]
        assert ("sdo_write", 1, 0x1000, 0, b"\x92\x01\0\0") in calls
        assert runtime.dispatch("object_dictionary", {"position": 1})[0].index == 0x1600
        mapping = runtime.dispatch("pdo_mapping", {"position": 1})
        assert mapping["tx"] == []
        assert [(entry.index, entry.bit_length, entry.bit_offset) for entry in mapping["rx"]] == [(0x6060, 8, 0)]

        before = list(calls)
        for state in (4, 8):
            with pytest.raises(RustSessionError) as caught:
                runtime.dispatch("request_state", {"position": 1, "state": state})
            assert str(caught.value) == "Rust 引擎暂不支持此操作，请断开后用原引擎重新连接"
        assert calls == before

        runtime.dispatch("register_reset", {"position": 1})
        assert apwr_calls[-2:] == [(1, 0x0040, b"R", 2000), (1, 0x0040, b"E", 2000)]
        assert write_calls[-1] == (0x02, 0, 0x0040, b"S", 2000)
        assert runtime.dispatch("disconnect", {}) == {"connected": False}
    finally:
        runtime.shutdown()


def test_rust_coe_rpc_logs_emergency_and_preserves_abort(monkeypatch, caplog):
    process = FramedProcess.scripted(
            {"ok": True, "result": None},
            {"ok": True, "result": {"data": "3400", "emergencies": []}},
            {"ok": True, "result": {
                "error": {"kind": "sdo_abort", "abort_code": 0x06010002, "message": "对象只读"},
                "emergencies": [{"code": 0x1234, "register": 7, "data": [1, 2, 3, 4, 5]}],
            }},
            {"ok": False, "error": {"kind": "failed", "message": "从站 2 邮箱未就绪"}},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        assert channel.sdo_read(2, 0x1000, 0, 4) == b"\x34\0"
        with pytest.raises(PassiveDiscoveryError) as caught:
            channel.sdo_write(2, 0x1000, 0, b"\x34\0")
        assert str(pysoem_backend.PysoemBackend._normalize_error(
            caught.value, "SDO write 0x1000:00",
        )) == "SDO write 0x1000:00 failed (0x06010002): 对象只读"
        assert "slave=2 code=0x1234 register=0x07 data=01 02 03 04 05" in caplog.text
        with pytest.raises(PassiveDiscoveryError, match="从站 2 邮箱未就绪"):
            channel.read_object_dictionary(2)
        requests = process.seen
        assert requests[1]["params"] == {"position": 2, "index": 0x1000, "subindex": 0, "size": 4}
        assert requests[2]["params"] == {"position": 2, "index": 0x1000, "subindex": 0, "data": "3400"}
    finally:
        channel.close()


def test_rust_dictionary_keeps_subindex_zero_and_full_name(monkeypatch):
    name = b"Device name longer than forty bytes, with suffix"
    entry = {
        "index": 0x1008, "subindex": 0, "name": list(name),
        "data_type": 9, "bit_length": 80, "access": 7,
    }
    channel = RustBusTransport("adapter")
    monkeypatch.setattr(channel, "open", lambda: None)
    monkeypatch.setattr(
        channel, "_request", lambda method, **params: {"data": [entry], "emergencies": []},
    )

    assert _json_value(channel.read_object_dictionary(2)) == [
        {**entry, "name": name.hex(" ").upper(), "source": "online"},
    ]


def test_rust_preop_only_configures_init_mailbox_and_skips_emulated():
    mailbox = bytes.fromhex("00108000260001008010800022000100")

    class FakeRust(FakeRustBus):
        def __init__(self):
            super().__init__("adapter")
            self.state = EtherCatState.INIT
            self.config = 0
            self.mailbox_ready = False
            self.error = False
            self.reject = False
            self.reads: list[int] = []
            self.writes: list[tuple[int, bytes]] = []
            self.sm_reads = 0

        def open(self):
            pass

        def close(self):
            pass

        def aprd(self, position, address, length, timeout_us=None):
            self.reads.append(address)
            if address in (0x0130, 0x0134, 0x0141, 0x0220, 0x0005):
                if address == 0x0130:
                    value = int(self.state) | (0x10 if self.error else 0)
                elif address == 0x0141:
                    value = self.config
                else:
                    value = 0
                return value.to_bytes(length, "little"), 1
            if address == 0x0800:
                return (mailbox[:length] if self.mailbox_ready else bytes(length)), 1
            return bytes(length), 1

        def apwr(self, position, address, data, timeout_us=None):
            self.writes.append((address, bytes(data)))
            if address == 0x0120:
                if self.reject:
                    self.error = True
                else:
                    self.state = EtherCatState(int.from_bytes(data, "little") & 0x0F)
            elif address == 0x0800:
                self.mailbox_ready = True

        def read_mailbox_sm_config(self, position, deadline):
            self.sm_reads += 1
            return mailbox

    def backend(state, config=0, mailbox_ready=False):
        channel = FakeRust()
        channel.state = state
        channel.config = config
        channel.mailbox_ready = mailbox_ready
        device = pysoem_backend.PysoemBackend()
        device._passive = channel
        device._connected = True
        device._slaves = [SlaveInfo(
            1, "Slave", SlaveIdentity(1, 2, 3, 4), state, 0, None, None, 0x1000,
            "E253", "LAN9252_COMPATIBLE",
        )]
        return device, channel

    device, channel = backend(EtherCatState.INIT)
    device.request_state(1, EtherCatState.PRE_OP, 2_000_000, process_data=False)
    assert channel.sm_reads == 1
    assert channel.writes == [
        (0x0806, b"\0"), (0x080E, b"\0"), (0x0800, mailbox),
        (0x0500, b"\x01"), (0x0120, b"\x02\0"),
    ]

    for state, config, reject in (
        (EtherCatState.SAFE_OP, 0, False),
        (EtherCatState.INIT, 1, False),
        (EtherCatState.BOOT, 0, True),
    ):
        device, channel = backend(state, config=config)
        channel.reject = reject
        if reject:
            with pytest.raises(CommunicationError, match="请求 PRE-OP 失败"):
                device.request_state(1, EtherCatState.PRE_OP, 2_000_000, process_data=False)
        else:
            device.request_state(1, EtherCatState.PRE_OP, 2_000_000, process_data=False)
        assert channel.sm_reads == 0
        assert 0x0800 not in channel.reads
        assert channel.writes == [(0x0120, b"\x02\0")]


def test_rust_coe_normalizes_errors_and_leaves_topology_checks_to_rust():
    class FakeRust(FakeRustBus):
        def __init__(self):
            super().__init__("adapter")
            self.topology_calls: list[str] = []

        def open(self):
            pass

        def close(self):
            pass

        def aprd(self, position, address, length, timeout_us=None):
            value = 2 if address == 0x0130 else 0
            return value.to_bytes(length, "little"), 1

        def brd(self, address, length, timeout_us=None):
            self.topology_calls.append("brd")
            return bytes(length), 1

        def read_many(self, command, adp, requests, timeout_us=2000):
            self.topology_calls.append("read_many")
            return [(b"\x11\x00", 1) for _ in requests]

        def sdo_read(self, position, index, subindex, size=0):
            raise ValueError("bad argument")

        def sdo_write(self, position, index, subindex, data):
            raise RustStationAddressError(f"无法确认从站 {position} 的通信地址，请重新扫描。")

        def read_object_dictionary(self, position):
            raise ValueError("bad argument")

    channel = FakeRust()
    device = pysoem_backend.PysoemBackend()
    device._passive = channel
    device._connected = True
    device._slaves = [SlaveInfo(
        1, "Slave", SlaveIdentity(1, 2, 3, 4), EtherCatState.PRE_OP, 0, None, None, 0x1000,
        "E253", "LAN9252_COMPATIBLE",
    )]
    device._write_fingerprints = {1: {0x0000: b"\x11\x00"}}

    with pytest.raises(CommunicationError, match="^SDO read 0x1000:00 failed: bad argument$"):
        device.sdo_read(1, 0x1000, 0)
    with pytest.raises(CommunicationError, match="^CoE SDO Info object dictionary failed: bad argument$"):
        device.read_object_dictionary(1)
    assert channel.topology_calls == []

    with pytest.raises(TopologyChangedError, match="^无法确认从站 1 的通信地址，请重新扫描。$"):
        device.sdo_write(1, 0x1000, 0, b"\x01")
    assert channel.topology_calls == []
