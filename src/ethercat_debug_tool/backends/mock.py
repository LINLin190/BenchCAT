from __future__ import annotations

import re
import struct
import time
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from ..models import (
    AdapterInfo,
    EtherCatState,
    PdoDirection,
    PdoEntry,
    RegisterRead,
    SlaveIdentity,
    SlaveInfo,
)
from ..sii.parser import inspect_sii_header
from .base import CommunicationError, EepromReadback
from .ethercat_backend import ReconfigResult


def _demo_eeprom(identity: SlaveIdentity, size: int = 2048) -> bytearray:
    data = bytearray(b"\xff" * size)
    header = bytearray(bytes.fromhex("900e80cc10270000000000000000"))
    crc = 0xFF
    for value in header:
        crc ^= value
        for _ in range(8):
            crc = ((crc << 1) ^ 0x07) & 0xFF if crc & 0x80 else (crc << 1) & 0xFF
    data[:16] = header + bytes([crc, 0])
    data[0x10:0x20] = struct.pack(
        "<IIII", identity.vendor_id, identity.product_code, identity.revision, identity.serial_number
    )
    data[0x7C:0x80] = struct.pack("<HH", size // 128 - 1, 1)
    data[0x80:0x82] = struct.pack("<H", 0xFFFF)
    return data


class MockBackend:
    """Stateful deterministic backend used for automated tests."""

    scan_link_up = None

    def __init__(self) -> None:
        self._connected = False
        identities = (
            SlaveIdentity(0x00001234, 0x00000001, 0x00010002, 0x18),
            SlaveIdentity(0x00001234, 0x00000002, 0x00010001, 0x25),
            SlaveIdentity(0x00001234, 0x00000003, 0x00010000, 0x31),
        )
        models = (
            ("E101", "ET1100_COMPATIBLE"),
            ("E252", "LAN9252_COMPATIBLE"),
            ("E253", "LAN9253_COMPATIBLE"),
        )
        self._slaves = [
            SlaveInfo(
                i + 1, f"Demo {model}", identity, EtherCatState.INIT, 0, 6, 6, 0x1001 + i, model, family
            )
            for i, (identity, (model, family)) in enumerate(zip(identities, models, strict=True))
        ]
        self._outputs = [bytearray(6) for _ in self._slaves]
        self._eeprom = [_demo_eeprom(identity) for identity in identities]
        self._registers = [bytearray(0x10000) for _ in self._slaves]
        for i, slave in enumerate(self._slaves):
            # Advertise the same channel capabilities used by the demo profile.
            self._registers[i][0x00:0x0A] = bytes(
                [(0x11, 0xC0, 0xC0)[i], 0, 0, 0, (8, 3, 8)[i], (8, 4, 8)[i], (8, 4, 8)[i], 0x0F, 0xCC, 0x01])
            self._registers[i][0x10:0x12] = slave.configured_address.to_bytes(2, "little")
            self._registers[i][0x130:0x132] = int(slave.state).to_bytes(2, "little")
            self._registers[i][0x134:0x136] = b"\x00\x00"
            self._registers[i][0x0502:0x0504] = b"\xc0\x00"
            self._registers[i][0x0110] = 1
            self._registers[i][0x0140:0x0142] = self._eeprom[i][:2]
            self._registers[i][0x0150:0x0152] = self._eeprom[i][2:4]
            hardware = ("4C 24 00 00 00 00 00 00", "01 00 52 92 25 00 00 00", "02 00 53 92 2D 68 00 00")
            self._registers[i][0x0E00:0x0E08] = bytes.fromhex(hardware[i])
        self._sdo: list[dict[tuple[int, int], bytes]] = []
        for slave in self._slaves:
            ident = slave.identity
            self._sdo.append(
                {
                    (0x1000, 0): (0x00020192).to_bytes(4, "little"),
                    (0x1008, 0): slave.name.encode("utf-8"),
                    (0x1018, 0): b"\x04",
                    (0x1018, 1): ident.vendor_id.to_bytes(4, "little"),
                    (0x1018, 2): ident.product_code.to_bytes(4, "little"),
                    (0x1018, 3): ident.revision.to_bytes(4, "little"),
                    (0x1018, 4): ident.serial_number.to_bytes(4, "little"),
                    (0x1C12, 0): b"\x01",
                    (0x1C12, 1): (0x1600).to_bytes(2, "little"),
                    (0x1C13, 0): b"\x01",
                    (0x1C13, 1): (0x1A00).to_bytes(2, "little"),
                    (0x1600, 0): b"\x02",
                    (0x1600, 1): (0x60400010).to_bytes(4, "little"),
                    (0x1600, 2): (0x607A0020).to_bytes(4, "little"),
                    (0x1601, 0): b"\x02",
                    (0x1601, 1): (0x60400010).to_bytes(4, "little"),
                    (0x1601, 2): (0x60FF0020).to_bytes(4, "little"),
                    (0x1A00, 0): b"\x02",
                    (0x1A00, 1): (0x60410010).to_bytes(4, "little"),
                    (0x1A00, 2): (0x60640020).to_bytes(4, "little"),
                    (0x1A01, 0): b"\x02",
                    (0x1A01, 1): (0x60410010).to_bytes(4, "little"),
                    (0x1A01, 2): (0x606C0020).to_bytes(4, "little"),
                    (0x6040, 0): b"\x06\x00",
                    (0x607A, 0): bytes(4),
                    (0x6041, 0): b"\x31\x12",
                    (0x6064, 0): bytes(4),
                    (0x60FF, 0): bytes(4),
                    (0x606C, 0): bytes(4),
                }
            )

    @property
    def connected(self) -> bool:
        return self._connected

    def enumerate_adapters(self) -> list[AdapterInfo]:
        return [AdapterInfo("demo0", "Demo EtherCAT Adapter (no hardware writes)")]

    def connect(self, adapter_name: str, allow_isolation: bool = False) -> bool:
        if adapter_name != "demo0":
            raise CommunicationError(f"Unknown demo adapter: {adapter_name}")
        self._connected = True
        return False

    def isolation_authorized(self) -> bool:
        return False

    def disconnect(self) -> None:
        self._connected = False

    def frame_stats(self) -> dict[str, Any]:
        self._check()
        return {
            "cyclic_sent": 0, "acyclic_sent": 0,
            "cyclic_lost": 0, "acyclic_lost": 0, "acyclic_wkc_errors": 0,
            "tx_errors": 0, "rx_errors": 0,
            "timestamp_ms": time.monotonic_ns() // 1_000_000,
        }

    def clear_frame_stats(self) -> dict[str, Any]:
        return self.frame_stats()

    def _check(self, position: int | None = None) -> None:
        if not self._connected:
            raise CommunicationError("Master is not connected")
        if position is not None and not 1 <= position <= len(self._slaves):
            raise CommunicationError(f"Slave {position} is not available")

    def scan(
        self, on_discovered: Callable[[list[SlaveInfo]], None] | None = None
    ) -> list[SlaveInfo]:
        self._check()
        headers = [inspect_sii_header(bytes(raw[:128])) for raw in self._eeprom]
        self._slaves = [
            replace(info, esc_info=bytes(self._registers[i][0x0000:0x000A]).hex(" ").upper(),
                    esc_hardware=bytes(self._registers[i][0x0E00:0x0E08]).hex(" ").upper(),
                    eeprom_written=False, **self._eeprom_registers(i),
                    eeprom_prefix=bytes(self._eeprom[i][:16]).hex(" ").upper(),
                    identity=SlaveIdentity(*struct.unpack_from("<IIII", self._eeprom[i], 0x10))
                    if headers[i].identity_valid else SlaveIdentity(0, 0, 0),
                    sii_status=headers[i].status, sii_error=headers[i].error,
                    eeprom_capacity=headers[i].capacity, identity_valid=headers[i].identity_valid,
                    state_error=None)
            for i, info in enumerate(self._slaves)
        ]
        if on_discovered is not None:
            on_discovered(list(self._slaves))
        return list(self._slaves)

    def update_eeprom_info(self, position: int, **changes: Any) -> SlaveInfo:
        i = position - 1
        self._slaves[i] = replace(self._slaves[i], **changes, **self._eeprom_registers(i))
        return self._slaves[i]

    def _eeprom_registers(self, i: int) -> dict[str, int]:
        regs = self._registers[i]
        return dict(eeprom_status=int.from_bytes(regs[0x502:0x504], "little"),
                    dl_status=int.from_bytes(regs[0x110:0x112], "little"),
                    pdi_type=regs[0x140], esc_config=regs[0x141],
                    pdi_config=regs[0x150], sync_latch_config=regs[0x151])

    def read_states(self, refresh_eeprom: bool = False) -> list[SlaveInfo]:
        self._check()
        if refresh_eeprom:
            self._slaves = [
                replace(info, **self._eeprom_registers(i))
                for i, info in enumerate(self._slaves)
            ]
        return list(self._slaves)

    def probe_states(self) -> list[SlaveInfo]:
        return self.read_states()

    def request_state(
        self, position: int | None, state: EtherCatState, timeout_us: int, *,
        cycle_period_ms: int = 20, sync: dict[str, dict[str, Any]] | None = None,
    ) -> list[SlaveInfo]:
        self._check(position)
        targets = range(len(self._slaves)) if position is None else (position - 1,)
        for idx in targets:
            self._slaves[idx] = replace(self._slaves[idx], state=state, raw_state=int(state), al_status=0)
            self._registers[idx][0x130:0x132] = int(state).to_bytes(2, "little")
        return list(self._slaves)

    def clear_error(self, position: int, timeout_us: int) -> list[SlaveInfo]:
        self._check(position)
        idx = position - 1
        slave = self._slaves[idx]
        if (slave.raw_state or int(slave.state)) & 0x10:
            self._slaves[idx] = replace(slave, raw_state=int(slave.state), al_status=0)
            self._registers[idx][0x130:0x132] = int(slave.state).to_bytes(2, "little")
            self._registers[idx][0x134:0x136] = bytes(2)
        return list(self._slaves)

    def reconfig(self, position: int, timeout_us: int) -> bool:
        return self.reconfig_with_result(position, timeout_us).succeeded

    def reconfig_with_result(self, position: int, timeout_us: int) -> ReconfigResult:
        self._check(position)
        return ReconfigResult(True, EtherCatState.SAFE_OP)

    def sdo_read(self, position: int, index: int, subindex: int, size: int = 0) -> bytes:
        self._check(position)
        try:
            data = self._sdo[position - 1][(index, subindex)]
        except KeyError as exc:
            raise CommunicationError(
                f"SDO abort 0x06020000: object 0x{index:04X}:{subindex:02X} does not exist"
            ) from exc
        return data if size == 0 else data[:size]

    def sdo_write(self, position: int, index: int, subindex: int, data: bytes) -> None:
        self._check(position)
        if (index, subindex) in {(0x1000, 0), (0x1018, 1), (0x1018, 2), (0x1018, 3)}:
            raise CommunicationError("SDO abort 0x06010002: object is read-only")
        self._sdo[position - 1][(index, subindex)] = bytes(data)
        if index in (0x1C12, 0x1C13) and subindex == 0:
            direction = PdoDirection.RX if index == 0x1C12 else PdoDirection.TX
            size = (sum(e.bit_length for e in self.read_pdo_mapping(position, direction)) + 7) // 8
            i = position - 1
            if direction is PdoDirection.RX:
                self._outputs[i] = bytearray(size)
                self._slaves[i] = replace(self._slaves[i], output_size=size)
            else:
                self._slaves[i] = replace(self._slaves[i], input_size=size)

    def read_coe_dictionary(self, position: int) -> list[dict[str, Any]]:
        self._check(position)
        objects = [
            {
                "index": index, "name": name, "object_code": 7, "max_subindex": 0,
                "entries": [{"subindex": 0, "name": name, "data_type": data_type,
                             "bit_length": bits, "access": access}],
            }
            for index, name, data_type, bits, access in [
                (0x1000, "Device type", 7, 32, 0x07),
                (0x6040, "Controlword", 6, 16, 0x7F),
                (0x6041, "Statusword", 6, 16, 0x87),
                (0x6064, "Position actual", 4, 32, 0x87),
                (0x607A, "Target position", 4, 32, 0x7F),
                (0x60FF, "Target velocity", 4, 32, 0x7F),
                (0x606C, "Velocity actual", 4, 32, 0x87),
            ]
        ]
        objects.insert(1, {
            "index": 0x1018, "name": "Identity", "object_code": 9, "max_subindex": 4,
            "entries": [
                {"subindex": subindex, "name": name, "data_type": 7 if subindex else 5,
                 "bit_length": 32 if subindex else 8, "access": 0x07}
                for subindex, name in enumerate(("Number of entries", "Vendor ID", "Product code", "Revision", "Serial number"))
            ],
        })
        for index, name in (
            (0x1600, "RxPDO-Map"), (0x1601, "Velocity RxPDO"),
            (0x1A00, "TxPDO-Map"), (0x1A01, "Velocity TxPDO"),
            (0x1C12, "RxPDO assignment"), (0x1C13, "TxPDO assignment"),
        ):
            assignment = index in (0x1C12, 0x1C13)
            objects.append({
                "index": index, "name": name, "object_code": 8 if assignment else 9, "max_subindex": 2,
                "entries": [
                    {"subindex": sub, "name": f"{name} {sub}", "access": 0x0F if assignment else 0x07,
                     "data_type": 5 if not sub else 6 if assignment else 7,
                     "bit_length": 8 if not sub else 16 if assignment else 32}
                    for sub in range(3)
                ],
            })
        return objects

    def read_coe_entry_descriptions(
        self, position: int, entries: list[dict[str, int]], objects: list[int] | None = None,
    ) -> dict[str, Any]:
        self._check(position)
        dictionary = self.read_coe_dictionary(position)
        by_object = {int(obj["index"]): str(obj["name"]) for obj in dictionary}
        by_entry = {
            (int(obj["index"]), int(entry["subindex"])): entry
            for obj in dictionary
            for entry in obj["entries"]
        }
        result_entries = []
        for item in entries:
            key = (int(item["index"]), int(item["subindex"]))
            found = by_entry.get(key)
            if found is not None:
                result_entries.append({
                    "index": key[0],
                    "subindex": key[1],
                    "name": found["name"],
                    "data_type": found["data_type"],
                    "bit_length": found["bit_length"],
                    "access": found["access"],
                })
        result_objects = [
            {"index": int(index), "name": by_object[int(index)]}
            for index in (objects or ())
            if int(index) in by_object
        ]
        return {"entries": result_entries, "objects": result_objects}

    def sdo_read_batch(self, position: int, items: list[dict[str, int]]) -> list[dict[str, bytes | str]]:
        self._check(position)
        objects = self._sdo[position - 1]
        indices = {index for index, _ in objects}
        values = []
        for item in items:
            index, subindex = item["index"], item["subindex"]
            if (index, subindex) in objects:
                values.append({"data": objects[index, subindex]})
            elif index in indices:
                values.append({"error": "SDO 中止 0x06090011：子索引不存在"})
            else:
                values.append({"error": "SDO 中止 0x06020000：对象不存在"})
        return values

    def sm_expectations(self, position: int, mailbox_ready: bool) -> list[tuple[int, int | None]]:
        sizes = [sum(entry.bit_length for entry in self.read_pdo_mapping(position, direction)) // 8
                 if mailbox_ready else None for direction in (PdoDirection.RX, PdoDirection.TX)]
        return [(1, 128), (2, 128), (3, sizes[0]), (4, sizes[1])]

    def read_pdo_mapping(self, position: int, direction: PdoDirection) -> list[PdoEntry]:
        self._check(position)
        values = self._sdo[position - 1]
        assignment = 0x1C12 if direction is PdoDirection.RX else 0x1C13
        entries = []
        offset = 0
        for sub in range(1, values[assignment, 0][0] + 1):
            index = int.from_bytes(values[assignment, sub], "little")
            for item in range(1, values[index, 0][0] + 1):
                raw = int.from_bytes(values[index, item], "little")
                obj, bits = raw >> 16, raw & 0xFF
                entries.append(PdoEntry(direction, index, obj, (raw >> 8) & 0xFF, bits, offset))
                offset += bits
        return entries

    def set_output(self, position: int, data: bytes) -> None:
        self._check(position)
        target = self._outputs[position - 1]
        if len(data) != len(target):
            raise ValueError(f"Output must be exactly {len(target)} bytes")
        target[:] = data

    def set_output_entry(self, position: int, bit_offset: int, bit_length: int, value: str) -> bytes:
        self._check(position)
        target = self._outputs[position - 1]
        if not 1 <= bit_length <= 64:
            raise ValueError("输出变量的位长度必须为 1 到 64。")
        if bit_offset < 0 or bit_offset + bit_length > len(target) * 8:
            raise ValueError("输出变量的位范围超出从站输出映像。")
        if re.fullmatch(r"[0-9a-fA-F]+", value) is None:
            raise ValueError("输出变量的值必须为无前缀的十六进制数字。")
        number = int(value, 16)
        if number >= 1 << bit_length:
            raise ValueError("输出变量的值超出位长度允许的范围。")
        mask = ((1 << bit_length) - 1) << bit_offset
        output = (int.from_bytes(target, "little") & ~mask) | (number << bit_offset)
        target[:] = output.to_bytes(len(target), "little")
        return bytes(target)

    def eeprom_read(self, position: int, word_address: int) -> bytes:
        self._check(position)
        start = word_address * 2
        return bytes(self._eeprom[position - 1][start : start + 4]).ljust(4, b"\xff")

    def eeprom_read_checked(self, position: int, word_address: int) -> EepromReadback:
        return EepromReadback(self.eeprom_read(position, word_address), 1, 0)

    def eeprom_read_block(
        self, position: int, word_address: int, byte_count: int
    ) -> EepromReadback:
        self._check(position)
        start = word_address * 2
        return EepromReadback(bytes(self._eeprom[position - 1][start : start + byte_count]), 1, 0)

    def eeprom_write(self, position: int, word_address: int, data: bytes) -> None:
        self._check(position)
        if len(data) != 2:
            raise ValueError("EEPROM writes are exactly one 16-bit word")
        start = word_address * 2
        self._eeprom[position - 1][start : start + 2] = data

    def register_read(self, position: int, address: int, size: int, timeout_us: int) -> bytes:
        self._check(position)
        if not 1 <= size <= 256 or address < 0 or address + size > 0x10000:
            raise ValueError("Register range is invalid")
        return bytes(self._registers[position - 1][address : address + size])

    def register_read_many(self, position: int, requests: list[tuple[int, int]], timeout_us: int) -> list[RegisterRead]:
        """Keep individual WKC and one acquisition time for a mock frame."""
        timestamp = time.time()
        return [RegisterRead(position, address, self.register_read(position, address, size, timeout_us),
                             1, 0.0, timestamp) for address, size in requests]

    def register_write(self, position: int, address: int, data: bytes, timeout_us: int) -> None:
        self._check(position)
        if not data or address < 0 or address + len(data) > 0x10000:
            raise ValueError("Register range is invalid")
        self._registers[position - 1][address : address + len(data)] = data

    def esc_reset(self, position: int) -> None:
        self._check(position)
        i = position - 1
        self._registers[i][0x0140:0x0142] = self._eeprom[i][:2]
        self._registers[i][0x0150:0x0152] = self._eeprom[i][2:4]

    def register_write_raw(self, position: int, address: int, data: bytes, timeout_us: int) -> int:
        """Expose the demo write counter through the raw access interface."""
        self.register_write(position, address, data, timeout_us)
        return 1
