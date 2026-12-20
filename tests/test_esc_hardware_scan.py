import struct

import pytest

from ethercat_debug_tool.backends import ethercat_backend
from ethercat_debug_tool.backends.base import CommunicationError
from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.backends.passive_discovery import PassiveDiscoveryError
from ethercat_debug_tool.backends.rust_bus import RustBusTransport, RustStationAddressError
from ethercat_debug_tool.models import EtherCatState
from ethercat_debug_tool.sii.parser import crc8


class ScanTransport(RustBusTransport):
    def __init__(self, adapter_name):
        super().__init__(adapter_name)
        self.esc_type = 0x11
        self.chip_id = 0
        self.calls = []
        self.topology = []
        self.fail_scan = False
        self.fail_assignment = False
        self.fail_close = False
        self.image = bytearray(128)
        self.image[0] = 1
        self.image[14] = crc8(self.image[:14])
        struct.pack_into("<IIII", self.image, 0x10, 1, 2, 3, 0x12345678)
        self.image[0x7E] = 1

    def open(self):
        pass

    def close(self):
        if self.fail_close:
            raise PassiveDiscoveryError("close failed")

    def _request(self, method, **params):
        self.calls.append((method, params))
        if method == "invalidate_topology":
            self.topology.clear()
        elif method == "brd":
            return "0000", 1
        elif method == "aprd":
            assert params["position"] == 1
            address = params["ado"]
            if self.fail_scan and address == 0x0000:
                return "0000", 0
            value = {0x0000: self.esc_type, 0x0E02: self.chip_id, 0x0130: 2}.get(address, 0)
            return value.to_bytes(params["length"], "little").hex(), 1
        elif method == "eeprom_read":
            assert (params["position"], params["start_word"], params["word_count"]) == (1, 0, 64)
            return self.image.hex()
        elif method == "build_topology":
            if self.fail_assignment:
                raise RustStationAddressError("从站 1 站地址分配失败：APWR 0x0010 写入失败，WKC=0")
            self.topology[:] = params["fingerprints"]
            return [0x1002]
        else:
            pytest.fail(f"Unexpected scan RPC: {method}")


@pytest.fixture
def scan_backend(monkeypatch):
    monkeypatch.setattr(ethercat_backend, "RustBusTransport", ScanTransport)
    backend = ethercat_backend.EthercatBackend()
    backend.connect("test")
    return backend, backend._passive


@pytest.mark.parametrize(("esc_type", "chip_id", "model", "family"), [
    (0x11, 0, "ET1100", "ET1100_COMPATIBLE"),
    (0x91, 0, "F28P65", "F28P65"),
    (0xC0, 0x9252, "LAN9252", "LAN9252_COMPATIBLE"),
    (0xC0, 0x9253, "LAN9253", "LAN9253_COMPATIBLE"),
    (0xAE, 0x9252, "E252", "LAN9252_COMPATIBLE"),
    (0xAE, 0x9253, "E252", "LAN9252_COMPATIBLE"),
    (0xAE, 0xE252, "E252", "LAN9252_COMPATIBLE"),
])
def test_rust_scan_uses_authoritative_esc_registers(scan_backend, esc_type, chip_id, model, family):
    backend, transport = scan_backend
    transport.esc_type, transport.chip_id = esc_type, chip_id

    info, = backend.scan()

    assert (info.chip_model, info.register_family) == (model, family)
    registers = [params["ado"] for method, params in transport.calls if method == "aprd"]
    assert registers.count(0x0E02) == (0 if esc_type in (0x11, 0x91) else 1)


def test_rust_scan_reads_serial_number_from_sii(scan_backend):
    backend, _transport = scan_backend
    info, = backend.scan()
    assert info.identity_valid
    assert info.identity.serial_number == 0x12345678


def test_rust_scan_publishes_confirmed_address_from_transport(scan_backend):
    backend, transport = scan_backend
    published = []
    info, = backend.scan(published.extend)

    assert [0x0010, "0000"] in [list(register) for register in transport.topology[0]]
    assert info.configured_address == 0x1002
    assert published == [info]


def test_failed_station_assignment_reports_reason_and_clears_scan_results(scan_backend):
    backend, transport = scan_backend
    assert backend.scan()
    transport.fail_assignment = True

    with pytest.raises(RustStationAddressError, match="从站 1 站地址分配失败.*WKC=0"):
        backend.scan()

    assert backend.read_states() == []
    assert transport._positions == () and transport.topology == []


def test_failed_rust_rescan_clears_old_slaves_and_topology(scan_backend):
    backend, transport = scan_backend
    assert backend.scan() and transport.topology
    transport.fail_scan = True

    with pytest.raises(CommunicationError, match="扫描从站失败"):
        backend.scan()

    assert backend.read_states() == []
    assert transport._positions == () and transport.topology == []
    transport.fail_scan = False
    transport.esc_type, transport.chip_id = 0xC0, 0x9253
    info, = backend.scan()
    assert info.chip_model == "LAN9253"


def test_failed_rust_close_clears_state_before_reconnect(scan_backend):
    backend, transport = scan_backend
    assert backend.scan()
    transport.fail_close = True

    with pytest.raises(PassiveDiscoveryError, match="close failed"):
        backend.disconnect()

    assert not backend.connected
    with pytest.raises(CommunicationError, match="Master is not connected"):
        backend.read_states()
    backend.connect("another-test")
    assert backend._passive is not transport
    assert backend.read_states() == []


def test_mock_state_refresh_does_not_replace_hardware_snapshot():
    backend = MockBackend()
    backend.connect("demo0")
    first = backend.scan()
    backend._registers[0][0xE00] ^= 0xFF
    assert backend.read_states() == first
    assert backend.request_state(1, EtherCatState.SAFE_OP, 2000)[0].esc_hardware == first[0].esc_hardware
    assert backend.scan()[0].esc_hardware != first[0].esc_hardware
