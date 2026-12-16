from dataclasses import replace

from ethercat_debug_tool.backends.ethercat_backend import EthercatBackend
from ethercat_debug_tool.backends.passive_discovery import PassiveSlave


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
            return {0x0130: b"\x02\x00", 0x0134: b"\x00\x00", 0x0502: b"\xC0\x00"}[address], 1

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
    assert backend.read_states(refresh_eeprom=True)[0].eeprom_status == 0x00C0
    assert not slave.events
    assert backend._slaves[0].eeprom_prefix == first.eeprom_prefix
    slave.data = bytes(16)
    assert backend.scan()[0].eeprom_prefix == bytes(16).hex(" ").upper()
