import os
import struct
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from ethercat_debug_tool.backends import ethercat_backend
from ethercat_debug_tool.backends.base import CommunicationError, TopologyChangedError
from ethercat_debug_tool.backends.passive_discovery import (
    PassiveDiscoveryError,
    PassiveMediaDisconnected,
    PassiveNoResponse,
)
from ethercat_debug_tool.backends.rust_bus import (
    MAX_FRAME_BYTES,
    RustAlError,
    RustBusTransport,
    RustCoeInfoUnavailable,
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
from ethercat_debug_tool.bridge import BridgeRuntime, _json_value, _structured_error
from ethercat_debug_tool.framing import read_frame, write_frame
from ethercat_debug_tool.models import (
    AdapterInfo,
    EtherCatState,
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
        return [0x1000 + position for position in range(1, len(fingerprints) + 1)]

    def check_write_topology(self, position):
        pass

    def station_read(self, position, address, length, timeout_us=None):
        return self.aprd(position, address, length, timeout_us)

    def station_read_many(self, position, requests, timeout_us):
        return self.read_many(0x01, 1 - position, requests, timeout_us)


def test_isolated_transport_waits_for_restore(monkeypatch):
    process = FramedProcess.scripted(
        {"ok": True, "result": {"isolated": True}},
        {"ok": True, "result": {"restored": True}},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    backend = ethercat_backend.EthercatBackend()
    assert backend.connect("adapter", True) is True
    assert backend.disconnect() == {"restored": True}
    assert [request["method"] for request in process.seen] == ["open", "close"]
    assert process.seen[0]["params"] == {"adapter": "adapter", "allow_isolation": True}


def test_frame_stats_round_trip_through_bridge(monkeypatch, tmp_path):
    class Writer:
        def event(self, *args):
            pass

    stats = {
        "cyclic_sent": 123, "acyclic_sent": 10, "cyclic_lost": 2, "acyclic_lost": 1, "acyclic_wkc_errors": 3,
        "tx_errors": 2, "rx_errors": 0, "timestamp_ms": 1000,
    }
    cleared = dict.fromkeys(stats, 0) | {"timestamp_ms": 1200}
    process = FramedProcess.scripted(
        {"ok": True, "result": None},
        {"ok": True, "result": stats},
        {"ok": True, "result": cleared},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    runtime = BridgeRuntime(Writer(), audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("connect", {"adapter": "adapter"})
        assert runtime.dispatch("frame_stats", {}) == stats
        assert runtime.dispatch("clear_frame_stats", {}) == cleared
        assert [request["method"] for request in process.seen] == ["open", "frame_stats", "clear_frame_stats"]
    finally:
        runtime.shutdown()


@pytest.mark.parametrize(
    ("kind", "exception"),
    [
        ("no_response", PassiveNoResponse),
        ("not_sent", RustNotSent),
        ("unconfirmed", RustUnconfirmed),
        ("media_disconnected", PassiveMediaDisconnected),
        ("station_address", RustStationAddressError),
        ("transition_timeout", RustTransitionTimeout),
        ("al_error", RustAlError),
        ("layout", RustLayoutError),
        ("unsupported_layout", RustUnsupportedLayoutError),
        ("not_in_cycle", RustNotInCycle),
        ("output_length", RustOutputLength),
        ("not_configured", RustNotConfigured),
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


def test_auto_scan_probe_only_sends_brd_and_closes_without_assigning_addresses(monkeypatch):
    process = FramedProcess.scripted({"ok": True, "result": None}, {"ok": True, "result": ["1100", 3]})
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    backend = ethercat_backend.EthercatBackend()
    assert backend.probe_adapter("other") == (3, None)
    assert not backend.connected and process.stdin.closed
    assert process.seen == [
        {"id": 1, "method": "open", "params": {"adapter": "other"}},
        {"id": 2, "method": "brd", "params": {"ado": 0, "length": 2, "timeout_us": None}},
    ]


@pytest.mark.parametrize("link_up", [True, False, None])
def test_empty_scan_preserves_link_state(monkeypatch, tmp_path, link_up):
    process = FramedProcess.scripted(
        {"ok": True, "result": None},
        {"ok": True, "result": None},
        {"ok": False, "error": {"kind": "no_response", "message": "no response"}},
        {"ok": True, "result": link_up},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))

    class Writer:
        def event(self, *_args, **_kwargs):
            pass

    runtime = BridgeRuntime(Writer(), audit_path=tmp_path / "audit.jsonl")
    try:
        runtime.dispatch("connect", {"adapter": "manual"})
        assert runtime.dispatch("scan", {}) == []
        assert runtime.snapshot()["last_scan"] == {"link_up": link_up}
        runtime.dispatch("disconnect", {})
        assert runtime.snapshot()["last_scan"] is None
    finally:
        runtime.shutdown()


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
        {"ok": True, "result": None},
        {"ok": True, "result": None},
        {"ok": True, "result": [0x1001]},
        {"ok": True, "result": ["0200", 1]},
        {"ok": True, "result": [["0200", 1]]},
        {"ok": True, "result": None},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        channel.invalidate_topology()
        assert channel.build_topology([{0: b"\x11\0", 0x0010: b"\x03\x10"}]) == [0x1001]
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
        assert channel.poll_events(1) == [
            ("cycle_fault", {"reason": "timeout", "positions": []}),
        ]
        events = channel.poll_events()
        if restart:
            assert len(events) == 1 and events[0][0] == "process_data"
            snapshot = events[0][1]
            assert snapshot.cycle_count == 25 and snapshot.actual_wkc == 0
        else:
            assert events == []
        assert channel.poll_events() == []
    finally:
        channel.close()


@pytest.mark.parametrize("connect_method", ["connect", "auto_scan"])
def test_rust_session_reads_through_one_engine_and_checks_state(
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
            return [0x1001]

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

    monkeypatch.setattr(ethercat_backend, "RustBusTransport", FakeRust)
    monkeypatch.setattr(BridgeRuntime, "_idle_monitor_loop", lambda self: None)
    runtime = BridgeRuntime(Writer(), audit_path=tmp_path / "audit.jsonl")
    try:
        assert runtime.dispatch("enumerate_adapters", {})[0].name == "adapter"
        key = "preferred_adapter" if connect_method == "auto_scan" else "adapter"
        assert runtime.dispatch(connect_method, {key: "adapter"})["connected"]
        assert runtime.dispatch("enumerate_adapters", {})[0].name == "adapter"
        slave, = runtime.dispatch("scan", {})
        assert slave.configured_address == 0x1001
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

        before = list(calls)
        method = "request_state"
        with pytest.raises(ValueError) as caught:
            runtime.dispatch(method, {"position": 1, "state": int(EtherCatState.BOOT)})
        error = _structured_error(
            caught.value, request_id=1, method=method, spec=runtime.registry.require(method),
            session_id=runtime.session_id,
        )
        assert error["code"] == "VALIDATION"
        assert error["user_message"] == "状态请求失败，请检查输入参数"
        assert error["operation_result"] == "failed"
        assert calls == before
        assert runtime.dispatch("disconnect", {}) == {"connected": False}
        assert calls[-1] == "close"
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

        def esc_reset(self, position):
            calls.append(("esc_reset", position))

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

        def read_coe_dictionary(self, position):
            calls.append(("coe_dictionary", position))
            return [{
                "index": 0x1600, "name": "PDO", "object_code": 9, "max_subindex": 1,
                "entries": [{"subindex": 1, "name": "PDO", "data_type": 7, "bit_length": 32, "access": 7}],
            }]

        def process_layout(self, position):
            calls.append(("process_layout", position))
            raise RustNotConfigured(f"从站 {position} 未配置过程数据")

        def request_state(self, position, state, period_ms, timeout_us):
            calls.append(("request_state", position, state, period_ms, timeout_us))
            self.al_state = state
            return {"al_status": state, "al_code": 0}

    class Writer:
        def event(self, *_args, **_kwargs):
            pass

    monkeypatch.setattr(ethercat_backend, "RustBusTransport", FakeRust)
    monkeypatch.setattr(BridgeRuntime, "_idle_monitor_loop", lambda self: None)
    runtime = BridgeRuntime(Writer(), audit_path=tmp_path / "audit.jsonl")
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
        with pytest.raises(CommunicationError, match="^从站 1 处于 INIT，请先将它切换到 PREOP$"):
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
        dictionary = runtime.dispatch("coe_dictionary", {"position": 1})
        assert dictionary["source"] == "sdo_info"
        assert dictionary["objects"][0]["index"] == 0x1600
        mapping = runtime.dispatch("pdo_mapping", {"position": 1})
        assert mapping["tx"] == []
        assert [(entry.index, entry.bit_length, entry.bit_offset) for entry in mapping["rx"]] == [(0x6060, 8, 0)]
        assert mapping["device_type"] == 0x00000192

        safes = runtime.dispatch("request_state", {"position": 1, "state": 4, "cycle_period_ms": 20})
        assert int(safes[0].state) == 4
        ops = runtime.dispatch("request_state", {"position": 1, "state": 8, "cycle_period_ms": 4})
        assert int(ops[0].state) == 8
        assert [call for call in calls if call[0] == "request_state" and call[2] in (4, 8)] == [
            ("request_state", 1, 4, 20, pytest.approx(2_000_000, abs=100_000)),
            ("request_state", 1, 8, 4, pytest.approx(2_000_000, abs=100_000)),
        ]

        runtime.dispatch("register_reset", {"position": 1})
        assert ("esc_reset", 1) in calls
        assert runtime.dispatch("disconnect", {}) == {"connected": False}
    finally:
        runtime.shutdown()


def test_coe_emergency_is_logged_and_queued_in_order(caplog):
    channel = RustBusTransport("adapter")
    channel.set_event_session(7)
    report = {"position": 2, "code": 0x1234, "register": 7, "data": [1, 2, 3, 4, 5]}
    channel._record_event({"event": "coe_emergency", "data": report})
    channel._record_event({"event": "coe_emergency", "data": {**report, "code": 0}})
    assert "slave=2 code=0x1234 register=0x07 data=01 02 03 04 05" in caplog.text
    assert channel.poll_events_with_session() == [
        ("coe_emergency", report, 7), ("coe_emergency", {**report, "code": 0}, 7),
    ]


def test_rust_coe_rpc_preserves_abort(monkeypatch):
    process = FramedProcess.scripted(
            {"ok": True, "result": None},
            {"ok": True, "result": {"data": "3400"}},
            {"ok": True, "result": {
                "error": {"kind": "sdo_abort", "abort_code": 0x06010002, "message": "对象只读"},
            }},
            {"ok": False, "error": {"kind": "failed", "message": "从站 2 邮箱未就绪"}},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        assert channel.sdo_read(2, 0x1000, 0, 4) == b"\x34\0"
        with pytest.raises(PassiveDiscoveryError) as caught:
            channel.sdo_write(2, 0x1000, 0, b"\x34\0")
        assert str(ethercat_backend.EthercatBackend._normalize_error(
            caught.value, "写入 SDO 0x1000:00",
        )) == "写入 SDO 0x1000:00失败（0x06010002）：对象只读"
        with pytest.raises(PassiveDiscoveryError, match="从站 2 邮箱未就绪"):
            channel.read_coe_dictionary(2)
        requests = process.seen
        assert requests[1]["params"] == {"position": 2, "index": 0x1000, "subindex": 0, "size": 4}
        assert requests[2]["params"] == {"position": 2, "index": 0x1000, "subindex": 0, "data": "3400"}
    finally:
        channel.close()


def test_rust_dictionary_keeps_subindex_zero_and_full_name(monkeypatch):
    name = "Device name longer than forty bytes, with suffix"
    entry = {
        "subindex": 0, "name": name,
        "data_type": 9, "bit_length": 80, "access": 7,
    }
    obj = {"index": 0x1008, "name": name, "object_code": 7, "max_subindex": 0, "entries": [entry]}
    channel = RustBusTransport("adapter")
    monkeypatch.setattr(channel, "open", lambda: None)
    monkeypatch.setattr(
        channel, "_request", lambda method, **params: {"data": [obj]},
    )

    assert _json_value(channel.read_coe_dictionary(2)) == [obj]


def test_rust_coe_entry_descriptions_rpc_forwards_items_and_errors(monkeypatch):
    payload = {
        "entries": [{"index": 0x6000, "subindex": 1, "name": "Switch 1", "data_type": 1, "bit_length": 1, "access": 7}],
        "objects": [{"index": 0x1A00, "name": "DI TxPDO-Map"}],
    }
    process = FramedProcess.scripted(
        {"ok": True, "result": None},
        {"ok": True, "result": {"data": payload}},
        {"ok": False, "error": {"kind": "coe_info_unavailable", "message": "从站不支持 SDO 信息"}},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        result = channel.read_coe_entry_descriptions(1, [{"index": 0x6000, "subindex": 1}], [0x1A00])
        assert result == payload
        assert process.seen[1]["method"] == "coe_entry_descriptions"
        assert process.seen[1]["params"] == {
            "position": 1,
            "entries": [{"index": 0x6000, "subindex": 1}],
            "objects": [0x1A00],
        }
        with pytest.raises(RustCoeInfoUnavailable, match="从站不支持 SDO 信息"):
            channel.read_coe_entry_descriptions(1, [{"index": 0x6000, "subindex": 1}], [])
    finally:
        channel.close()


def test_rust_sdo_read_batch_preserves_item_order_and_raises_mailbox_error(monkeypatch):
    process = FramedProcess.scripted(
        {"ok": True, "result": None},
        {"ok": True, "result": {"data": [
            {"data": "0102"}, {"error": "SDO 中止 0x06020000：对象不存在"}, {"data": "03"},
        ]}},
        {"ok": True, "result": {"error": {
            "kind": "no_response", "message": "邮箱超时：等待 SM1 响应", "abort_code": None,
        }}},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    items = [{"index": index, "subindex": 0} for index in (0x2000, 0x2001, 0x2002)]
    try:
        assert _json_value(channel.sdo_read_batch(2, items)) == [
            {"data": "01 02"}, {"error": "SDO 中止 0x06020000：对象不存在"}, {"data": "03"},
        ]
        assert process.seen[1]["method"] == "sdo_read_batch"
        assert process.seen[1]["params"] == {"position": 2, "items": items}
        with pytest.raises(PassiveDiscoveryError, match="邮箱超时"):
            channel.sdo_read_batch(2, items)
    finally:
        channel.close()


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
            self.rust_requests: list[tuple[int, int, int]] = []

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

        def request_state(self, position, state, period_ms, timeout_us):
            self.rust_requests.append((position, state, period_ms))
            self.state = EtherCatState(state)
            return {"al_status": state, "al_code": 0}

    def backend(state, config=0, mailbox_ready=False):
        channel = FakeRust()
        channel.state = state
        channel.config = config
        channel.mailbox_ready = mailbox_ready
        device = ethercat_backend.EthercatBackend()
        device._passive = channel
        device._connected = True
        device._slaves = [SlaveInfo(
            1, "Slave", SlaveIdentity(1, 2, 3, 4), state, 0, None, None, 0x1000,
            "E253", "LAN9252_COMPATIBLE",
        )]
        return device, channel

    device, channel = backend(EtherCatState.INIT)
    device.request_state(1, EtherCatState.PRE_OP, 2_000_000)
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
            with pytest.raises(CommunicationError, match="请求 PREOP 失败"):
                device.request_state(1, EtherCatState.PRE_OP, 2_000_000)
        else:
            device.request_state(1, EtherCatState.PRE_OP, 2_000_000)
        assert channel.sm_reads == 0
        assert 0x0800 not in channel.reads
        if state is EtherCatState.SAFE_OP:
            assert channel.rust_requests == [(1, 2, 20)]
            assert channel.writes == []
        else:
            assert channel.rust_requests == []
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
            raise RustStationAddressError(f"无法确认从站 {position} 的站地址，请重新扫描")

        def read_coe_dictionary(self, position):
            raise ValueError("bad argument")

    channel = FakeRust()
    device = ethercat_backend.EthercatBackend()
    device._passive = channel
    device._connected = True
    device._slaves = [SlaveInfo(
        1, "Slave", SlaveIdentity(1, 2, 3, 4), EtherCatState.PRE_OP, 0, None, None, 0x1000,
        "E253", "LAN9252_COMPATIBLE",
    )]

    with pytest.raises(CommunicationError, match="^读取 SDO 0x1000:00失败：bad argument$"):
        device.sdo_read(1, 0x1000, 0)
    with pytest.raises(CommunicationError, match="^读取对象字典失败：bad argument$"):
        device.read_coe_dictionary(1)
    assert channel.topology_calls == []

    with pytest.raises(TopologyChangedError, match="^无法确认从站 1 的站地址，请重新扫描$"):
        device.sdo_write(1, 0x1000, 0, b"\x01")
    assert channel.topology_calls == []


def test_rust_bus_converts_events_to_worker_payloads():
    channel = RustBusTransport("adapter")
    slaves = [
        SlaveInfo(1, "One", SlaveIdentity(1, 1, 1, 1), EtherCatState.PRE_OP, 0, 2, 2),
        SlaveInfo(2, "Two", SlaveIdentity(1, 1, 1, 2), EtherCatState.PRE_OP, 0, 2, 2),
        SlaveInfo(3, "Three", SlaveIdentity(1, 1, 1, 3), EtherCatState.PRE_OP, 0, 2, 2),
    ]
    channel.set_slaves(slaves)
    channel.set_event_session(9)
    data = {
        "cycle_count": 5, "timeout_count": 1, "wkc_error_count": 2, "consecutive_errors": 0,
        "last_interval_us": 1000, "max_interval_us": 1200,
        "period_us": 2000, "late_count": 3, "max_jitter_us": 250, "missed_ticks": 4,
        "slaves": [{
            "position": 2, "inputs": "0102", "outputs": "03",
            "actual_wkc": 3, "expected_wkc": 3, "input_valid": True, "layout_revision": 4,
        }],
    }
    channel._record_event({"event": "process_data", "data": data})
    channel._record_event({"event": "process_data", "data": {**data, "cycle_count": 6}})
    events = channel.poll_events_with_session()
    assert len(events) == 1
    kind, snapshot, session = events[0]
    assert (kind, session) == ("process_data", 9)
    assert snapshot.inputs == (b"", b"\x01\x02", b"")
    assert snapshot.outputs == (b"", b"\x03", b"")
    assert (snapshot.actual_wkc, snapshot.expected_wkc) == (3, 3)
    assert (snapshot.cycle_count, snapshot.timeout_count, snapshot.wkc_error_count) == (6, 1, 2)
    assert (snapshot.period_us, snapshot.late_count, snapshot.max_interval_us, snapshot.missed_ticks) == (
        2000, 3, 1200, 4,
    )
    assert snapshot.max_jitter_us == 250

    channel._record_event({"event": "process_data", "data": {**data, "max_jitter_us": None}})
    _, empty_snapshot, _ = channel.poll_events_with_session()[0]
    assert empty_snapshot.max_jitter_us is None

    channel._record_event({"event": "cycle_members", "data": {"period_ms": 10, "positions": [2, 3]}})
    events = channel.poll_events_with_session()
    assert [(event_kind, [item.position for item in payload], event_session)
            for event_kind, payload, event_session in events] == [("cycle_started", [2, 3], 9)]

    channel._record_event({"event": "process_data", "data": {**data, "cycle_count": 7}})
    channel._record_event({"event": "cycle_members", "data": {"period_ms": None, "positions": []}})
    channel._record_event({"event": "cycle_members", "data": {"period_ms": 2, "positions": [2]}})
    stopped, restarted = channel.poll_events_with_session()
    assert stopped == ("cycle_stopped", [], 9)
    assert (restarted[0], [item.position for item in restarted[1]], restarted[2]) == ("cycle_started", [2], 9)

    channel._record_event({"event": "slaves_changed", "data": {
        "slaves": [{"position": 2, "al_status": 0x14, "al_code": 0x001B}],
    }})
    (kind, changed, session), = channel.poll_events_with_session()
    assert (kind, session) == ("slaves_changed", 9)
    assert [item.position for item in changed] == [1, 2, 3]
    assert changed[1].state is EtherCatState.SAFE_OP
    assert (changed[1].raw_state, changed[1].al_status) == (0x14, 0x001B)
    assert changed[1].observed_al_status == 0x001B

    channel._record_event({"event": "process_data", "data": {**data, "cycle_count": 7}})
    channel._record_event({"event": "cycle_fault", "data": {"reason": "timeout", "positions": [2]}})
    fault, unknown = channel.poll_events_with_session()
    assert fault == ("cycle_fault", {"reason": "timeout", "positions": [2]}, 9)
    assert unknown[0] == "slaves_changed" and unknown[2] == 9
    assert unknown[1][1].state_error_kind == "no_response"
    assert unknown[1][1].last_confirmed_raw_state == 0x14


@pytest.mark.parametrize("readback", [[], [{"position": 2, "al_status": 0x14, "al_code": 0x1B}]])
def test_cycle_dropout_survives_other_station_state_changes(readback):
    device = ethercat_backend.EthercatBackend()
    channel = RustBusTransport("offline")
    device._passive = channel
    device._slaves = [
        SlaveInfo(p, str(p), SlaveIdentity(1, 2, 3, p), EtherCatState.OP, 0, 2, 2, raw_state=8)
        for p in (1, 2)
    ]
    device._sync_rust_slaves()
    channel._record_event({"event": "cycle_members", "data": {"positions": [1, 2]}})
    channel._record_event({"event": "cycle_fault", "data": {"reason": "al_state", "positions": [2]}})
    channel._record_event({"event": "cycle_members", "data": {"positions": [1]}})
    channel._record_event({"event": "slaves_changed", "data": {"slaves": readback}})
    device._apply_rust_state_result(1, {"al_status": 4, "al_code": 0}, None)
    second = device._slaves[1]
    delivered = channel.poll_events()[-1][1]
    assert delivered[0].state == EtherCatState.SAFE_OP
    assert second == channel._slaves[1] == delivered[1]
    if readback:
        assert (second.state, second.raw_state, second.al_status) == (EtherCatState.SAFE_OP, 0x14, 0x1B)
        assert second.state_error is None
    else:
        assert second.raw_state is None and second.state_error_kind == "no_response"
        assert second.last_confirmed_state == EtherCatState.OP


@pytest.mark.parametrize("when", ["before_al", "during_sm", "during_eeprom"])
@pytest.mark.parametrize("confirmed", [False, True])
def test_refresh_orders_al_observations_per_station(monkeypatch, when, confirmed):
    device = ethercat_backend.EthercatBackend()
    channel = RustBusTransport("offline")
    device._passive = channel
    device._connected = True
    device._slaves = [
        SlaveInfo(p, str(p), SlaveIdentity(1, 2, 3, p), EtherCatState.OP, 0, 2, 2, raw_state=8)
        for p in (1, 2)
    ]
    device._sync_rust_slaves()
    trigger = {"before_al": 0x0134, "during_sm": 5, "during_eeprom": 0x0502}[when]

    def read(position, address, size, timeout):
        if position == 1 and address == trigger:
            channel._record_event({"event": "cycle_fault", "data": {"reason": "al_state", "positions": [2]}})
            channel._record_event({"event": "cycle_members", "data": {"positions": [1]}})
            readback = [{"position": 2, "al_status": 0x14, "al_code": 0x1B}] if confirmed else []
            channel._record_event({"event": "slaves_changed", "data": {"slaves": readback}})
        return {0x0130: 8, 0x0502: 0xC0}.get(address, 0).to_bytes(size, "little"), 1

    monkeypatch.setattr(channel, "aprd", read)
    if not confirmed and when != "before_al":
        with pytest.raises(ethercat_backend.StateReadFailure) as exc:
            device.read_states(refresh_eeprom=True)
        refreshed = exc.value.slaves
    else:
        refreshed = device.read_states(refresh_eeprom=True)
    events = [payload for kind, payload in channel.poll_events() if kind == "slaves_changed"]
    assert len(events) == 2
    for records in [refreshed, device._slaves, *events]:
        second = records[1]
        assert (second.input_size, second.output_size, second.eeprom_status) == (0, 0, 0xC0)
        if when == "before_al":
            assert (second.raw_state, second.observed_al_status, second.state_error_kind) == (8, 0, None)
        elif confirmed:
            assert (second.raw_state, second.observed_al_status, second.last_confirmed_raw_state) == (0x14, 0x1B, 0x14)
        else:
            assert (second.raw_state, second.observed_al_status, second.state_error_kind) == (None, None, "no_response")


def test_rust_bus_exposes_state_output_and_layout_rpc(monkeypatch):
    layout = {
        "revision": 3, "source": "coe", "expected_wkc": 3,
        "outputs": {"bytes": 2, "entries": [
            {"pdo_index": 0x1600, "index": 0x6040, "subindex": 0, "bit_offset": 0, "bit_length": 16},
        ]},
        "inputs": {"bytes": 6, "entries": []},
    }
    process = FramedProcess.scripted(
        {"ok": True, "result": None},
        {"ok": True, "result": {"al_status": 4, "al_code": 0}},
        {"ok": True, "result": {"cycle_count": 7}},
        {"ok": True, "result": {"cycle_count": 8, "data": "0f02"}},
        {"ok": True, "result": layout},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        assert channel.request_state(2, 4, 20, 3000) == {"al_status": 4, "al_code": 0}
        assert channel.set_output(2, b"\x01\x02") == {"cycle_count": 7}
        assert channel.set_output_entry(2, 0, 8, "F") == {"cycle_count": 8, "data": "0f02"}
        assert channel.process_layout(2) == layout
        assert [(entry["method"], entry["params"]) for entry in process.seen[1:]] == [
            ("request_state", {"position": 2, "state": 4, "period_ms": 20, "timeout_us": 3000}),
            ("set_output", {"position": 2, "data": "0102"}),
            ("set_output_entry", {"position": 2, "bit_offset": 0, "bit_length": 8, "value": "F"}),
            ("process_layout", {"position": 2}),
        ]
    finally:
        channel.close()


def test_rust_bus_attaches_new_error_fields(monkeypatch):
    process = FramedProcess.scripted(
        {"ok": True, "result": None},
        {"ok": False, "error": {
            "kind": "layout", "message": "无法确认输入和输出配置，未能切换到 SAFEOP。",
            "position": 2, "from_state": 2, "to_state": 4, "al_status": 0x12, "al_code": 0x1B,
        }},
    )
    monkeypatch.setattr(RustBusTransport, "_start", staticmethod(lambda: process))
    channel = RustBusTransport("adapter")
    try:
        with pytest.raises(RustLayoutError) as caught:
            channel.request_state(2, 4, 10, 2000)
        assert str(caught.value) == "无法确认输入和输出配置，未能切换到 SAFEOP。"
        assert caught.value.kind == "layout"
        assert caught.value.position == 2
        assert (caught.value.al_status, caught.value.al_code) == (0x12, 0x1B)
    finally:
        channel.close()


def test_rust_request_state_routes_by_target_and_station_state():
    class FakeRust(FakeRustBus):
        def __init__(self):
            super().__init__("adapter")
            self.states = {1: EtherCatState.INIT, 2: EtherCatState.SAFE_OP}
            self.writes: list[tuple[int, int, bytes]] = []
            self.requests: list[tuple[int, int, int]] = []
            self.sync_requests: list[dict] = []

        def open(self):
            pass

        def close(self):
            pass

        def aprd(self, position, address, length, timeout_us=None):
            if address == 0x0130:
                value = int(self.states[position])
            elif address == 0x0141:
                value = 1
            else:
                value = 0
            return value.to_bytes(length, "little"), 1

        def apwr(self, position, address, data, timeout_us=None):
            self.writes.append((position, address, bytes(data)))
            if address == 0x0120:
                self.states[position] = EtherCatState(int.from_bytes(data, "little") & 0x0F)

        def request_state(self, position, state, period_ms, timeout_us, **kwargs):
            self.requests.append((position, state, period_ms))
            self.sync_requests.append(kwargs)
            self.states[position] = EtherCatState(state)
            sizes = {"input_size": 6, "output_size": 2 if state == 4 else 4} if state in (4, 8) else {}
            return {"al_status": state, "al_code": 0, **sizes}

    channel = FakeRust()
    device = ethercat_backend.EthercatBackend()
    device._passive = channel
    device._connected = True
    device._slaves = [
        SlaveInfo(1, "One", SlaveIdentity(1, 2, 3, 4), EtherCatState.INIT, 0, None, None),
        SlaveInfo(2, "Two", SlaveIdentity(1, 2, 3, 5), EtherCatState.SAFE_OP, 0, None, None),
    ]

    states = device.request_state(1, EtherCatState.SAFE_OP, 2_000_000, cycle_period_ms=20)
    assert channel.requests == [(1, 4, 20)]
    assert (1, 0x0120, b"\x02\x00") in channel.writes
    assert states[0].state is EtherCatState.SAFE_OP and states[1].state is EtherCatState.SAFE_OP
    assert (states[0].input_size, states[0].output_size, states[0].pdo_size_source) == (6, 2, "mapped")

    writes = list(channel.writes)
    states = device.request_state(2, EtherCatState.PRE_OP, 2_000_000)
    assert channel.requests[-1] == (2, 2, 20)
    assert channel.writes == writes
    assert states[1].state is EtherCatState.PRE_OP

    config = {"mode": "dc", "shift_us": 50, "assign_activate": 0x0300}
    device.request_state(None, EtherCatState.OP, 8_000_000, cycle_period_ms=4, sync={"1": config})
    assert [(s.input_size, s.output_size) for s in device._slaves] == [(6, 4), (6, 4)]
    assert channel.requests[-2:] == [(1, 8, 4), (2, 8, 4)]
    assert channel.sync_requests[-2:] == [{"sync": config}, {}]


def test_rust_all_station_request_stops_on_first_failure():
    class FakeRust(FakeRustBus):
        def __init__(self):
            super().__init__("adapter")
            self.requests: list[tuple[int, int, int]] = []

        def open(self):
            pass

        def close(self):
            pass

        def aprd(self, position, address, length, timeout_us=None):
            value = int(EtherCatState.PRE_OP) if address == 0x0130 else 0
            return value.to_bytes(length, "little"), 1

        def request_state(self, position, state, period_ms, timeout_us):
            self.requests.append((position, state, period_ms))
            error = RustLayoutError("无法确认输入和输出配置，未能切换到 SAFEOP。")
            error.position = position
            error.kind = "layout"
            raise error

    channel = FakeRust()
    device = ethercat_backend.EthercatBackend()
    device._passive = channel
    device._connected = True
    device._slaves = [
        SlaveInfo(position, f"Slave {position}", SlaveIdentity(1, 2, 3, position),
                  EtherCatState.PRE_OP, 0, None, None)
        for position in (1, 2, 3)
    ]
    with pytest.raises(ethercat_backend.StateRequestFailure) as caught:
        device.request_state(None, EtherCatState.SAFE_OP, 2_000_000, cycle_period_ms=10)
    assert caught.value.position == 1
    assert isinstance(caught.value.__cause__, RustLayoutError)
    assert channel.requests == [(1, 4, 10)]


def test_rust_pdo_layout_output_and_process_data_routes():
    class FakeRust(FakeRustBus):
        def __init__(self):
            super().__init__("adapter")
            self.layout_calls: list[int] = []
            self.outputs: list[tuple[int, bytes]] = []

        def open(self):
            pass

        def close(self):
            pass

        def process_layout(self, position):
            self.layout_calls.append(position)
            return {
                "revision": 3, "source": "coe", "expected_wkc": 3,
                "outputs": {"bytes": 2, "entries": [
                    {"pdo_index": 0x1600, "index": 0x6040, "subindex": 0,
                     "bit_offset": 0, "bit_length": 16},
                ]},
                "inputs": {"bytes": 2, "entries": [
                    {"pdo_index": 0x1A00, "index": 0x6041, "subindex": 0,
                     "bit_offset": 0, "bit_length": 16},
                ]},
            }

        def set_output(self, position, data):
            self.outputs.append((position, bytes(data)))
            return {"cycle_count": 5}

        def set_output_entry(self, position, bit_offset, bit_length, value):
            assert (position, bit_offset, bit_length, value) == (1, 0, 8, "000F")
            return {"cycle_count": 6, "data": "0f02"}

    channel = FakeRust()
    device = ethercat_backend.EthercatBackend()
    device._passive = channel
    device._connected = True
    device._slaves = [
        SlaveInfo(1, "One", SlaveIdentity(1, 2, 3, 4), EtherCatState.OP, 0, 2, 2),
    ]
    device._sync_rust_slaves()

    rx = device.read_pdo_mapping(1, ethercat_backend.PdoDirection.RX)
    tx = device.read_pdo_mapping(1, ethercat_backend.PdoDirection.TX)
    assert channel.layout_calls == [1, 1]
    assert [(entry.direction, entry.pdo_index, entry.index, entry.subindex, entry.bit_offset, entry.bit_length)
            for entry in rx] == [(ethercat_backend.PdoDirection.RX, 0x1600, 0x6040, 0, 0, 16)]
    assert [(entry.direction, entry.pdo_index, entry.index, entry.subindex, entry.bit_offset, entry.bit_length)
            for entry in tx] == [(ethercat_backend.PdoDirection.TX, 0x1A00, 0x6041, 0, 0, 16)]

    device.set_output(1, b"\x01\x02")
    assert channel.outputs == [(1, b"\x01\x02")]
    assert device.set_output_entry(1, 0, 8, "000F") == b"\x0f\x02"

    channel._record_event({"event": "process_data", "data": {
        "cycle_count": 8, "timeout_count": 0, "wkc_error_count": 0, "consecutive_errors": 0,
        "slaves": [{"position": 1, "inputs": "AABB", "outputs": "CCDD",
                    "actual_wkc": 3, "expected_wkc": 3, "input_valid": True, "layout_revision": 3}],
    }})
    (kind, snapshot, _session), = device.poll_events_with_session(1)
    assert kind == "process_data"
    assert snapshot.inputs == (b"\xaa\xbb",)
    assert snapshot.outputs == (b"\xcc\xdd",)
    assert (snapshot.actual_wkc, snapshot.expected_wkc, snapshot.cycle_count) == (3, 3, 8)


def test_rust_reconfig_restores_safe_op():
    class FakeRust(FakeRustBus):
        def __init__(self):
            super().__init__("adapter")
            self.state = EtherCatState.SAFE_OP
            self.writes: list[tuple[int, bytes]] = []
            self.requests: list[tuple[int, int, int]] = []

        def open(self):
            pass

        def close(self):
            pass

        def aprd(self, position, address, length, timeout_us=None):
            if address == 0x0130:
                value = int(self.state)
            elif address == 0x0141:
                value = 1
            else:
                value = 0
            return value.to_bytes(length, "little"), 1

        def apwr(self, position, address, data, timeout_us=None):
            self.writes.append((address, bytes(data)))
            if address == 0x0120:
                self.state = EtherCatState(int.from_bytes(data, "little") & 0x0F)

        def read_mailbox_sm_config(self, position, deadline):
            return b""

        def request_state(self, position, state, period_ms, timeout_us):
            self.requests.append((position, state, period_ms))
            self.state = EtherCatState(state)
            return {"al_status": state, "al_code": 0}

    channel = FakeRust()
    device = ethercat_backend.EthercatBackend()
    device._passive = channel
    device._connected = True
    device._slaves = [
        SlaveInfo(1, "One", SlaveIdentity(1, 2, 3, 4), EtherCatState.SAFE_OP, 0, 2, 2),
    ]
    result = device.reconfig_with_result(1, 2_000_000)
    assert result.succeeded and result.target is EtherCatState.SAFE_OP
    assert result.notice is None
    assert channel.requests == [(1, 4, 10)]
    assert (0x0120, b"\x01\x00") in channel.writes
    assert (0x0120, b"\x02\x00") in channel.writes


def test_rust_request_state_maps_transition_and_al_errors():
    class FakeRust(FakeRustBus):
        def __init__(self, error):
            super().__init__("adapter")
            self.error = error

        def open(self):
            pass

        def close(self):
            pass

        def aprd(self, position, address, length, timeout_us=None):
            value = int(EtherCatState.PRE_OP) if address == 0x0130 else 0
            return value.to_bytes(length, "little"), 1

        def request_state(self, position, state, period_ms, timeout_us):
            error = type(self.error)(str(self.error))
            for key, value in self.error.__dict__.items():
                setattr(error, key, value)
            raise error

    def device(error):
        channel = FakeRust(error)
        backend = ethercat_backend.EthercatBackend()
        backend._passive = channel
        backend._connected = True
        backend._slaves = [
            SlaveInfo(1, "One", SlaveIdentity(1, 2, 3, 4), EtherCatState.PRE_OP, 0, None, None),
        ]
        return backend, channel

    timeout = RustTransitionTimeout("transition timeout")
    timeout.position = 1
    timeout.al_status = 0x12
    timeout.al_code = 0x001B
    backend, _channel = device(timeout)
    with pytest.raises(ethercat_backend.StateRequestFailure) as caught:
        backend.request_state(1, EtherCatState.SAFE_OP, 2_000_000)
    assert caught.value.timed_out is True
    assert caught.value.position == 1
    assert caught.value.phase == "transition"
    assert isinstance(caught.value.cause, ethercat_backend.StateTransitionTimeoutError)

    al_error = RustAlError("slave rejected state")
    al_error.position = 1
    al_error.al_status = 0x14
    al_error.al_code = 0x001B
    backend, _channel = device(al_error)
    with pytest.raises(ethercat_backend.StateRequestFailure) as caught:
        backend.request_state(1, EtherCatState.SAFE_OP, 2_000_000)
    assert isinstance(caught.value.cause, RustAlError)
    assert caught.value.observed[1] == (0x14, 0x001B)

    no_response = PassiveNoResponse("AL status read did not return")
    no_response.al_status = 4
    no_response.al_code = 0
    backend, _channel = device(no_response)
    with pytest.raises(ethercat_backend.StateRequestFailure) as caught:
        backend.request_state(1, EtherCatState.OP, 2_000_000)
    assert isinstance(caught.value.cause, PassiveNoResponse)
    assert caught.value.observed[1] == (4, 0)

    not_sent = RustNotSent("EtherCAT request expired before transmission")
    backend, _channel = device(not_sent)
    with pytest.raises(RustNotSent, match="expired before transmission"):
        backend.request_state(1, EtherCatState.SAFE_OP, 2_000_000)
