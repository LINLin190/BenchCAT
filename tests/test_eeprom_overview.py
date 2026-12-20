from dataclasses import replace

from ethercat_debug_tool.backends.ethercat_backend import EthercatBackend
from ethercat_debug_tool.backends.passive_discovery import PassiveSlave
from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.services.sync_mapping import read_sync_mapping


class EepromSlave:
    state = 2
    al_status = 0

    def __init__(self, size=8, owner=b"\x01\x01", failure=None):
        self.size, self.owner, self.failure = size, owner, failure
        self.status = 0x40C0 if size == 8 else 0x4080
        self.data = bytes.fromhex("8D 0E 03 44 88 13 00 00 00 00 00 00 00 00 E4 00")
        self.events = []
        self.word = 0


def test_scan_keeps_pre_read_status_and_refresh_does_not_read_eeprom(monkeypatch):
    slave = EepromSlave()
    backend = EthercatBackend()
    backend._connected = True
    backend._adapter_name = "mock"

    class Passive:
        def aprd(self, _position, address, _size, timeout_us=None):
            if address == 0x0005:
                return b"\x00", 1
            return {0x0130: b"\x02\x00", 0x0134: b"\x00\x00", 0x0502: b"\xC0\x00",
                    0x0110: b"\x01\x00", 0x0140: b"\x8d\x0e", 0x0150: b"\x03\x44"}[address], 1

    backend._passive = Passive()
    monkeypatch.setattr(
        "ethercat_debug_tool.backends.ethercat_backend.passive_discover",
        lambda *_args, **_kwargs: [
            PassiveSlave(
                1, 2, 0, (1, 2, 3, 0), 0x1001, 0x80, b"\x00", b"\x52\x92",
                b"", 0x40C0, 0, 0, "test", eeprom_prefix=slave.data,
            )
        ],
    )
    first = backend.scan()[0]
    assert first.eeprom_status == 0x40C0
    assert first.eeprom_prefix == slave.data.hex(" ").upper()
    assert slave.status == 0x40C0
    slave.events.clear()
    assert backend.read_states()[0] == replace(first, raw_state=2)
    assert not slave.events
    updated = backend.read_states(refresh_eeprom=True)[0]
    assert (updated.eeprom_status, updated.dl_status, updated.pdi_type, updated.esc_config,
            updated.pdi_config, updated.sync_latch_config) == (0xc0, 1, 0x8d, 14, 3, 68)
    assert not slave.events
    assert backend._slaves[0].eeprom_prefix == first.eeprom_prefix
    original = backend._passive.aprd
    backend._passive.aprd = lambda pos, addr, *args: (b"", 0) if addr == 0x0150 else original(pos, addr, *args)
    failed = backend.read_states(refresh_eeprom=True)[0]
    assert failed.pdi_config is None and failed.sync_latch_config is None
    assert failed.dl_status == 1 and "0x0150" in failed.scan_errors[0]
    slave.data = bytes(16)
    assert backend.scan()[0].eeprom_prefix == bytes(16).hex(" ").upper()


def test_sync_mapping_reads_two_frames_without_watchdog_status(monkeypatch):
    backend = MockBackend()
    backend.connect("demo0")
    backend.scan()
    frames = []
    read = backend.register_read_many

    def capture(position, requests, timeout_us):
        assert position == 2
        frames.append(requests)
        return read(position, requests, timeout_us)

    monkeypatch.setattr(backend, "register_read_many", capture)
    monkeypatch.setattr(backend, "sm_expectations", lambda *_: [(3, 5), (1, 128), (2, 128), (4, None)])
    regs = backend._registers[1]
    regs[0x800:0x808] = bytes.fromhex("00 12 06 00 64 00 01 00")
    regs[0x600:0x610] = bytes.fromhex("08 00 00 00 06 00 00 07 00 12 00 02 01 00 00 00")
    regs[0x400:0x402] = (2498).to_bytes(2, "little")
    regs[0x420:0x422] = (1000).to_bytes(2, "little")
    regs[0x442] = 7
    result = read_sync_mapping(backend, 2)
    assert len(frames) == 2 and frames[1] == [(0x800, 32), (0x600, 48)]
    assert all(not address <= 0x440 < address + size for frame in frames for address, size in frame)
    assert result["sms"][0] == dict(index=0, kind=3, expected=5, start=0x1200, length=6, active=True, watchdog=True)
    assert result["sms"][3]["expected"] is None
    assert result["watchdog_ns"] == 100_000_000 and result["timeouts"] == 7
    assert result["fmmus"] == [dict(index=0, logical=8, physical=0x1200, length=6, access=2)]
