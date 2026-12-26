import struct

import pytest

from ethercat_debug_tool.backends.passive_discovery import (
    PassiveDiscoveryError,
    PassiveMediaDisconnected,
    _sii_summary,
    discover,
)
from ethercat_debug_tool.sii.generator import SiiGenerator
from ethercat_debug_tool.sii.parser import inspect_sii_header, validate_eeprom_range


class DiscoveryTransport:
    def __init__(self, image):
        self.image = image
        self.reads = []
        self.eeprom_reads = []
        self.failed_address = None
        self.registers = {
            0x0000: b"\x11\x00\x02\x00\x08\x03\x08\x0f\xcc\x00", 0x0130: b"\x08\x00", 0x0134: bytes(2),
            0x0010: bytes(2), 0x0140: b"\x05\x0e", 0x0502: b"\xC0\x00",
            0x0110: b"\x01\x10", 0x0150: b"\x03\x44",
            0x0E00: b"\x4C\x24" + bytes(6),
            # Nonstandard placement/direction: SM0 IN, SM1 OUT, SM2 mailbox.
            0x0800: b"".join(struct.pack("<HHBBBB", 0x1000 + i * 256, size, control, 0, 1, 0)
                             for i, (size, control) in enumerate([(232, 0x20), (226, 0x24), (128, 0x26)])),
        }

    def open(self):
        pass

    def brd(self, address, size):
        return bytes(size), 1

    def aprd(self, position, address, size):
        assert position == 1
        self.reads.append(address)
        return (bytes(size), 0) if address == self.failed_address else (self.registers[address], 1)

    def eeprom_read(self, position, word, count):
        self.eeprom_reads.append((word, count))
        return self.image[word * 2:(word + count) * 2]


def test_discovery_uses_live_sm_and_never_writes_al_or_configuration(sample_esi):
    channel = DiscoveryTransport(SiiGenerator().generate(sample_esi.devices[0]).image)
    info, = discover(transport=channel)
    assert info.state == 8 and info.configured_address == 0
    assert (info.dl_status, info.pdi_type, info.esc_config, info.pdi_config, info.sync_latch_config) == (0x1001, 5, 14, 3, 68)
    assert (info.sm_input_size, info.sm_output_size) == (232, 226)
    assert info.sii_status == "header_valid" and info.identity_valid
    assert info.eeprom_capacity == 2048
    assert 0x0E02 not in channel.reads and 0x0E00 in channel.reads
    assert info.esc_hardware == b"\x4C\x24" + bytes(6)
    assert info.esc_type == b"\x11\x00" and info.esc_info.hex() == "110002000803080fcc00"
    assert channel.reads.count(0x0000) == 1 and 0x0005 not in channel.reads
    assert channel.eeprom_reads == [(0, 64), (0x40, 256)]


@pytest.mark.parametrize("fill", [0, 255])
def test_blank_eeprom_keeps_esc_and_state_access(fill):
    channel = DiscoveryTransport(bytes([fill]) * 2048)
    info, = discover(transport=channel)
    assert info.state == 8 and info.sii_status == "blank"
    assert info.eeprom_capacity is None and not info.identity_valid
    assert info.eeprom_prefix == bytes([fill]) * 16
    assert channel.eeprom_reads == [(0, 64)]


def test_optional_wkc_failure_is_not_a_real_zero(sample_esi):
    channel = DiscoveryTransport(SiiGenerator().generate(sample_esi.devices[0]).image)
    channel.failed_address = 0x0800
    info, = discover(transport=channel)
    assert info.sm_input_size is None and info.sm_output_size is None
    assert any("0x0800" in error and "WKC=0" in error for error in info.scan_errors)
    channel.failed_address = 0x0000
    with pytest.raises(PassiveDiscoveryError, match="0x0000"):
        discover(transport=channel)


def test_missing_eeprom_does_not_hide_slave():
    channel = DiscoveryTransport(b"")
    info, = discover(transport=channel)
    assert info.state == 8 and info.sii_status == "unreadable"
    assert info.eeprom_prefix_error and info.eeprom_capacity is None


def test_partial_fixed_area_still_preserves_successful_prefix():
    info, = discover(transport=DiscoveryTransport(bytes(range(16))))
    assert info.eeprom_prefix == bytes(range(16)) and info.eeprom_prefix_error is None
    assert info.sii_status == "unreadable" and info.sii_error


def test_category_read_failure_is_not_reported_as_invalid_content(sample_esi):
    image = SiiGenerator().generate(sample_esi.devices[0]).image
    info, = discover(transport=DiscoveryTransport(image[:0x90]))
    assert info.sii_status == "unreadable" and info.sii_error == "SII 类别读取不完整"
    broken = bytearray(image)
    broken[0x80:0x84] = struct.pack("<HH", 10, 0xFFFF)
    info, = discover(transport=DiscoveryTransport(bytes(broken)))
    assert info.sii_status == "invalid" and "超出声明容量" in info.sii_error


def test_link_failure_is_not_an_empty_success(monkeypatch):
    channel = DiscoveryTransport(b"")

    def disconnected(*args):
        raise PassiveMediaDisconnected("网卡链路未连接")

    monkeypatch.setattr(channel, "brd", disconnected)
    with pytest.raises(PassiveMediaDisconnected):
        discover(transport=channel)


@pytest.mark.parametrize("offset,value", [(0, 0xFF), (0x7C, 0xFFFF), (0x7E, 0)])
def test_invalid_header_never_drives_unbounded_capacity(sample_esi, offset, value):
    raw = bytearray(SiiGenerator().generate(sample_esi.devices[0]).image)
    raw[offset:offset + 2] = value.to_bytes(2, "little")
    header = inspect_sii_header(raw[:128])
    assert header.status == "invalid" and header.error
    assert header.capacity is None and not header.identity_valid


@pytest.mark.parametrize("word,size", [(-1, 2), (0, 0), (0, 3), (0x10000, 2), (0, 131074)])
def test_raw_eeprom_range_rejects_invalid_values(word, size):
    with pytest.raises(ValueError):
        validate_eeprom_range(word, size)


def test_sii_category_bounds_and_strings_are_checked():
    with pytest.raises(ValueError, match="超出声明容量"):
        _sii_summary(struct.pack("<HH", 10, 0xFFFF), 2048)
    with pytest.raises(ValueError, match="字符串"):
        _sii_summary(struct.pack("<HH", 10, 1) + b"\x01\x20", 2048)
    with pytest.raises(ValueError, match="缺少结束标记"):
        _sii_summary(bytes(128), 256)
    # A scan prefix may end in a category whose remainder was intentionally not read.
    assert _sii_summary(struct.pack("<HH", 10, 50), 2048) == (None, None)
