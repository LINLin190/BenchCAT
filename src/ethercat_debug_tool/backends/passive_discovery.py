from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from ..sii.parser import inspect_sii_header


class PassiveDiscoveryError(RuntimeError):
    """Raised when an EtherCAT register exchange cannot complete."""


class PassiveMediaDisconnected(PassiveDiscoveryError):
    """Raised when the network adapter has no physical link."""


class PassiveNoResponse(PassiveDiscoveryError):
    """Raised when no matching EtherCAT response arrives."""


# Bound each exchange so control and PDO work can run between register frames.
REGISTER_FRAME_DATAGRAMS = 15
REGISTER_FRAME_PAYLOAD = 1498  # Ethernet payload minus the EtherCAT header.


@dataclass(frozen=True, slots=True)
class PassiveSlave:
    position: int
    state: int
    al_status: int
    identity: tuple[int, int, int, int]
    configured_address: int | None
    pdi_type: int | None
    esc_type: bytes
    chip_id: bytes
    esc_hardware: bytes
    eeprom_status: int | None
    sm_input_size: int | None
    sm_output_size: int | None
    name: str | None = None
    product_type: str | None = None
    product_model: str | None = None
    eeprom_prefix: bytes | None = None
    eeprom_prefix_error: str | None = None
    sii_status: str = "unknown"
    sii_error: str | None = None
    eeprom_capacity: int | None = None
    identity_valid: bool | None = None
    scan_errors: tuple[str, ...] = ()
    pdi_config: int | None = None
    dl_status: int | None = None
    esc_config: int | None = None
    sync_latch_config: int | None = None
    esc_info: bytes = b""


def _u16(data: bytes, offset: int = 0) -> int:
    return int.from_bytes(data[offset : offset + 2], "little")


def _u32(data: bytes, offset: int = 0) -> int:
    return int.from_bytes(data[offset : offset + 4], "little")


def _sm_sizes(data: bytes) -> tuple[int | None, int | None]:
    input_size = 0
    output_size = 0
    for sm_index in range(len(data) // 8):
        base = sm_index * 8
        length = _u16(data, base + 2)
        control = data[base + 4]
        if not (data[base + 6] & 1) or not length or control & 3 == 2:
            continue
        if control & 0x0C == 0:
            input_size += length
        elif control & 0x0C == 4:
            output_size += length
    return (input_size, output_size) if data else (None, None)


def _sii_summary(
    data: bytes, capacity: int | None = None,
) -> tuple[str | None, str | None]:
    strings: tuple[str, ...] = ()
    general = b""
    offset = 0
    while offset + 2 <= len(data):
        kind = _u16(data, offset)
        if kind == 0xFFFF:
            break
        if offset + 4 > len(data):
            if capacity is not None and len(data) + 0x80 >= capacity:
                raise ValueError("SII 类别头部不完整")
            break
        words = _u16(data, offset + 2)
        payload_end = offset + 4 + words * 2
        if capacity is not None and payload_end + 0x80 > capacity:
            raise ValueError(f"SII 类别 0x{kind:04X} 超出声明容量")
        if payload_end > len(data):
            break
        payload = data[offset + 4 : payload_end]
        if kind == 0x000A and payload:
            parsed: list[str] = []
            cursor = 1
            for _ in range(payload[0]):
                if cursor >= len(payload):
                    raise ValueError("SII 字符串类别不完整")
                length = payload[cursor]
                cursor += 1
                if cursor + length > len(payload):
                    raise ValueError("SII 字符串长度超出类别边界")
                parsed.append(payload[cursor : cursor + length].decode("latin-1", errors="replace"))
                cursor += length
            strings = tuple(parsed)
        elif kind == 0x001E:
            general = payload
        offset = payload_end
    else:
        if capacity is not None and len(data) + 0x80 >= capacity:
            raise ValueError("SII 类别缺少结束标记")

    def string(index: int) -> str | None:
        return strings[index - 1] if 0 < index <= len(strings) else None

    product_type = string(general[0]) if len(general) >= 1 else None
    product_model = string(general[2]) or string(general[3]) if len(general) >= 4 else None
    return product_type, product_model


def discover(*, transport: Any) -> list[PassiveSlave]:
    channel = transport
    channel.open()
    try:
        _, count = channel.brd(0x0000, 2)
    except PassiveNoResponse:
        return []
    result: list[PassiveSlave] = []
    for position in range(1, count + 1):
        errors: list[str] = []

        def read(
            address: int, size: int, *, required: bool = False,
            position: int = position, errors: list[str] = errors,
        ) -> bytes:
            try:
                data, wkc = channel.aprd(position, address, size)
                if wkc != 1 or len(data) != size:
                    raise PassiveDiscoveryError(f"WKC={wkc}，长度 {len(data)}/{size}")
                return data
            except PassiveMediaDisconnected:
                raise
            except PassiveDiscoveryError as exc:
                detail = f"从站 {position} 0x{address:04X}：{exc}"
                if required:
                    raise PassiveDiscoveryError(detail) from exc
                errors.append(detail)
                return b""

        # Type, revision, build, FMMU / SM count, RAM size, port descriptor and features.
        esc_info = read(0x0000, 10, required=True)
        esc_type = esc_info[:2]
        state_data = read(0x0130, 2)
        if state_data and (_u16(state_data) & 0x0F) not in (1, 2, 3, 4, 8):
            errors.append(f"AL 状态值无效：0x{_u16(state_data):04X}")
        al_code = read(0x0134, 2)
        configured = read(0x0010, 2)
        dl_status = read(0x0110, 2)
        pdi = read(0x0140, 2)
        pdi_config = read(0x0150, 2)
        chip_id = read(0x0E02, 2) if esc_type[0] not in (0x11, 0x91) else b""
        hardware = read(0x0E00, 8)
        sm_count = esc_info[5]
        sm_data = read(0x0800, min(sm_count, 16) * 8) if sm_count else b""
        sm_input_size, sm_output_size = _sm_sizes(sm_data) if sm_count else (0, 0)
        product_type = None
        product_model = None
        eeprom_prefix = None
        eeprom_prefix_error = None
        identity = (0, 0, 0, 0)
        identity_valid = False
        sii_status, sii_error, capacity = "unreadable", None, None
        try:
            fixed = channel.eeprom_read(position, 0, 64)
            if len(fixed) >= 16:
                eeprom_prefix = fixed[:16]
            if len(fixed) != 128:
                raise PassiveDiscoveryError("EEPROM 固定区读取不完整")
            header = inspect_sii_header(fixed)
            sii_status, sii_error, capacity = header.status, header.error, header.capacity
            identity_valid = header.identity_valid
            if identity_valid:
                identity = tuple(_u32(fixed, offset) for offset in (0x10, 0x14, 0x18, 0x1C))
        except PassiveDiscoveryError as exc:
            sii_error = str(exc)
            if eeprom_prefix is None:
                eeprom_prefix_error = sii_error
        try:
            category_words = min(max(capacity // 2 - 0x40, 0), 256) if capacity else 0
            if category_words:
                categories = channel.eeprom_read(position, 0x40, category_words)
                if len(categories) != category_words * 2:
                    raise PassiveDiscoveryError("SII 类别读取不完整")
                product_type, product_model = _sii_summary(categories, capacity)
        except PassiveDiscoveryError as exc:
            sii_status, sii_error = "unreadable", str(exc)
        except ValueError as exc:
            sii_status, sii_error = "invalid", str(exc)
        eeprom_status_data = read(0x0502, 2)
        result.append(
            PassiveSlave(
                position,
                _u16(state_data),
                _u16(al_code),
                identity,
                _u16(configured) if len(configured) == 2 else None,
                pdi[0] if pdi else None,
                esc_type,
                chip_id,
                hardware,
                _u16(eeprom_status_data) if len(eeprom_status_data) == 2 else None,
                sm_input_size,
                sm_output_size,
                product_model or product_type,
                product_type,
                product_model,
                eeprom_prefix,
                eeprom_prefix_error,
                sii_status,
                sii_error,
                capacity,
                identity_valid,
                tuple(errors),
                pdi_config[0] if pdi_config else None,
                _u16(dl_status) if dl_status else None,
                pdi[1] if pdi else None,
                pdi_config[1] if pdi_config else None,
                esc_info,
            )
        )
    return result
