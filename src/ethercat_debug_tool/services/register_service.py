from __future__ import annotations

import time
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from ..backends.base import CommunicationError, EtherCatBackend
from ..backends.passive_discovery import REGISTER_FRAME_DATAGRAMS, REGISTER_FRAME_PAYLOAD
from ..models import AccessSemantics, RegisterRead


@dataclass(frozen=True, slots=True)
class RegisterDefinition:
    address: int
    width: int
    name: str
    access: AccessSemantics
    group: str
    description: str


@dataclass(frozen=True, slots=True)
class RegisterWritePlan:
    position: int
    address: int
    semantics: AccessSemantics
    current: bytes
    target: bytes
    changed_mask: bytes
    known_register: bool
    definition_id: str | None = None


@dataclass(frozen=True, slots=True)
class RegisterWriteResult:
    fpwr_wkc: int
    readback: bytes | None
    verified: bool | None
    conclusion: str


@dataclass(frozen=True, slots=True)
class RawRegisterWriteResult:
    write_wkc: int | None
    readback: RegisterRead | None
    write_error: str | None
    read_error: str | None


def changed_mask(current: bytes, target: bytes) -> bytes:
    if len(current) != len(target):
        raise ValueError("Current and target widths differ")
    return bytes(a ^ b for a, b in zip(current, target, strict=True))


class RegisterService:
    def __init__(self, backend: EtherCatBackend) -> None:
        self.backend = backend

    def read(
        self,
        position: int,
        address: int,
        size: int,
        timeout_us: int = 2000,
        *,
        address_space: str = "esc_core",
        master_access_allowed: bool = True,
    ) -> RegisterRead:
        # Memory windows use the same absolute EtherCAT address space as core CSRs.
        if address_space not in {"esc_core", "user_ram", "process_ram"} or not master_access_allowed:
            raise PermissionError("This register is not reachable through the EtherCAT master register path")
        if not 1 <= size <= 256 or not 0 <= address <= 0xFFFF or address + size > 0x10000:
            raise ValueError("Register read must stay within 0x0000–0xFFFF and be 1–256 bytes")
        started = time.perf_counter()
        data = self.backend.register_read(position, address, size, timeout_us)
        return RegisterRead(position, address, data, 1, (time.perf_counter() - started) * 1000, time.time())

    @staticmethod
    def read_frames(requests: Iterable[tuple[int, int]]) -> list[list[tuple[int, int]]]:
        """Pack exact register widths, preserving one WKC per register."""
        frames: list[list[tuple[int, int]]] = []
        payload = 0
        for address, size in sorted(set(requests)):
            if not 1 <= size <= 256 or not 0 <= address < address + size <= 0x10000:
                raise ValueError("Invalid register read range")
            if not frames or len(frames[-1]) >= REGISTER_FRAME_DATAGRAMS or payload + size + 12 > REGISTER_FRAME_PAYLOAD:
                frames.append([])
                payload = 0
            frames[-1].append((address, size))
            payload += size + 12
        return frames

    def prepare_write(
        self,
        position: int,
        address: int,
        target: bytes,
        semantics: AccessSemantics,
        known_register: bool,
        expected_width: int | None = None,
        expected_semantics: AccessSemantics | None = None,
        definition_id: str | None = None,
        address_space: str = "esc_core",
        master_access_allowed: bool = True,
        direct_write_allowed: bool = True,
        timeout_us: int = 2000,
    ) -> RegisterWritePlan:
        if known_register and (address_space not in {"esc_core", "user_ram", "process_ram"} or not master_access_allowed):
            raise PermissionError("This register is not reachable through the EtherCAT master register path")
        if known_register and not direct_write_allowed:
            raise PermissionError("Read-only or unavailable register cannot be written")
        if semantics is AccessSemantics.RO:
            raise PermissionError("Read-only register cannot be written")
        if not 1 <= len(target) <= 256 or address < 0 or address + len(target) > 0x10000:
            raise ValueError("Register write must stay within 0x0000–0xFFFF and be 1–256 bytes")
        if known_register and expected_width is not None and len(target) != expected_width:
            raise ValueError(f"Known register write must be exactly {expected_width} bytes")
        if known_register and expected_semantics is not None and semantics is not expected_semantics:
            raise ValueError("Known register access semantics do not match the catalog definition")
        # Direct writes must reach the ESC even when a pre-read would fail or change state.
        no_baseline = semantics in {AccessSemantics.WO, AccessSemantics.DIRECT}
        current = (
            b"" if no_baseline else self.read(position, address, len(target), timeout_us).data
        )
        return RegisterWritePlan(
            position,
            address,
            semantics,
            current,
            bytes(target),
            b"" if no_baseline else changed_mask(current, target),
            known_register,
            definition_id,
        )

    def read_raw(self, position: int, address: int, size: int, timeout_us: int = 2000) -> RegisterRead:
        """Read one exact range while preserving the response working counter."""
        if not 1 <= size <= 256 or not 0 <= address < address + size <= 0x10000:
            raise ValueError("Register read must stay within 0x0000–0xFFFF and be 1–256 bytes")
        return self.backend.register_read_many(position, [(address, size)], timeout_us)[0]

    def read_bus_counters(self, position: int) -> dict[str, Any]:
        requests = [(0x0110, 2), (0x0300, 20)]
        status, counters = self.backend.register_read_many(position, requests, 2000)
        for (address, size), result in zip(requests, (status, counters), strict=True):
            if result.wkc != 1 or len(result.data) != size:
                raise CommunicationError(
                    f"读取错误计数失败（0x{address:04X}，WKC={result.wkc}）"
                )
        data = counters.data
        return {
            "position": position,
            "dl_status": int.from_bytes(status.data, "little"),
            "ports": [
                {
                    "invalid_frame": data[2 * port],
                    "rx_error": data[2 * port + 1],
                    "forwarded": data[8 + port],
                    "lost_link": data[16 + port],
                }
                for port in range(4)
            ],
            "processing_unit": data[12],
            "pdi": data[13],
            "pdi_error_code": data[14] | (data[15] << 8),
        }

    def clear_bus_counters(self, position: int) -> None:
        for address in (0x0300, 0x0310, 0x030C, 0x030D):
            wkc = self.backend.register_write_raw(position, address, b"\x00", 2000)
            if wkc != 1:
                raise CommunicationError(f"从站 {position} 错误计数清零失败（0x{address:04X}，WKC={wkc}）")

    def write_raw(self, position: int, address: int, target: bytes, timeout_us: int = 2000) -> RawRegisterWriteResult:
        """Write once, then read once regardless of the write counter or transport error."""
        if not 1 <= len(target) <= 256 or not 0 <= address < address + len(target) <= 0x10000:
            raise ValueError("Register write must stay within 0x0000–0xFFFF and be 1–256 bytes")
        write_wkc, readback = None, None
        write_error, read_error = None, None
        try:
            write_wkc = self.backend.register_write_raw(position, address, target, timeout_us)
        except Exception as exc:
            write_error = str(exc)
        # Both transactions run inside one worker task; no other command can intervene.
        try:
            readback = self.read_raw(position, address, len(target), timeout_us)
        except Exception as exc:
            read_error = str(exc)
        return RawRegisterWriteResult(write_wkc, readback, write_error, read_error)

    def execute_write(self, plan: RegisterWritePlan, timeout_us: int = 2000) -> RegisterWriteResult:
        if plan.semantics is AccessSemantics.DIRECT:
            result = self.write_raw(plan.position, plan.address, plan.target, timeout_us)
            if result.write_error is not None:
                raise RuntimeError(f"写入失败：{result.write_error}")
            if result.write_wkc != 1:
                return RegisterWriteResult(result.write_wkc or 0, None, False, f"写入失败：WKC={result.write_wkc}")
            if result.read_error:
                return RegisterWriteResult(1, None, None, f"已写入，回读失败：{result.read_error}")
            if result.readback is None or result.readback.wkc != 1:
                wkc = result.readback.wkc if result.readback is not None else None
                return RegisterWriteResult(1, None, None, f"已写入，回读未取得有效值（WKC={wkc}）")
            return RegisterWriteResult(1, result.readback.data, None, "已写入并回读，请对照字段确认")
        if plan.semantics is not AccessSemantics.WO:
            current = self.read(plan.position, plan.address, len(plan.target), timeout_us).data
            if current != plan.current:
                raise RuntimeError("写入失败：寄存器当前值已变化，请重新操作。")
        self.backend.register_write(plan.position, plan.address, plan.target, timeout_us)
        if plan.semantics in {AccessSemantics.WO, AccessSemantics.SELF_CLEARING}:
            return RegisterWriteResult(1, None, None, "已写入，此类寄存器无法回读确认")
        readback = self.read(plan.position, plan.address, len(plan.target), timeout_us).data
        if plan.semantics is AccessSemantics.RW:
            valid = readback == plan.target
        elif plan.semantics is AccessSemantics.W1C:
            valid = all(
                (actual & requested) == 0 for actual, requested in zip(readback, plan.target, strict=True)
            )
        elif plan.semantics is AccessSemantics.W1S:
            valid = all(
                (actual & requested) == requested
                for actual, requested in zip(readback, plan.target, strict=True)
            )
        elif plan.semantics is AccessSemantics.WAC:
            valid = all(actual == 0 for actual in readback)
        elif plan.semantics is AccessSemantics.VOLATILE:
            return RegisterWriteResult(1, readback, None, "已写入，寄存器值会随硬件变化，请自行确认")
        else:
            valid = False
        return RegisterWriteResult(1, readback, valid, "已写入，回读一致" if valid else _mismatch_text(plan, readback))


def _mismatch_text(plan: RegisterWritePlan, readback: bytes) -> str:
    """Name the values the user has to compare, in the notation of the register page."""
    def text(data: bytes) -> str:
        return f"0x{int.from_bytes(data, 'little'):0{len(data) * 2}X}" if len(data) <= 8 else data.hex(" ").upper()

    if plan.semantics is AccessSemantics.RW:
        return f"写入 {text(plan.target)}，回读 {text(readback)}，不一致"
    action = "置位" if plan.semantics is AccessSemantics.W1S else "清零"
    return f"写入后未{action}，当前值 {text(readback)}"


class ResetService:
    """Must be called as one exclusive worker task after EEPROM image verification."""

    def __init__(self, backend: EtherCatBackend) -> None:
        self.backend = backend

    def reset_ecat(self, position: int) -> tuple[bool, bool, bool]:
        self.backend.esc_reset(position)
        return (True, True, True)
