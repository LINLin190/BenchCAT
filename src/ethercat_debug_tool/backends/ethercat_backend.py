from __future__ import annotations

import logging
import os
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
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
from ..sii.parser import validate_eeprom_range
from .base import (
    CommunicationError,
    EepromReadback,
    EnvironmentError,
    TopologyChangedError,
)
from .passive_discovery import (
    PassiveDiscoveryError,
    PassiveMediaDisconnected,
    PassiveNoResponse,
    PassiveSlave,
    _sm_sizes,
)
from .passive_discovery import discover as passive_discover
from .rust_bus import (
    RustAlError,
    RustBusTransport,
    RustCoeInfoUnavailable,
    RustCoeUnsupported,
    RustIsolationError,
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

logger = logging.getLogger(__name__)


class AlControlWriteError(CommunicationError):
    """The master could not confirm the AL Control write."""
@dataclass(frozen=True, slots=True)
class ReconfigResult:
    succeeded: bool
    target: EtherCatState
    notice: str | None = None


class StateTransitionTimeoutError(CommunicationError):
    """The requested AL state was not reached before the transition deadline."""


class StateRegisterReadError(CommunicationError):
    """A state-control register could not be read."""


class StateValueError(StateRegisterReadError):
    """A responding slave returned an invalid AL state value."""


class StateReadFailure(CommunicationError):
    """Retain per-slave observations when a state refresh is incomplete."""

    def __init__(self, slaves: list[SlaveInfo]) -> None:
        super().__init__("；".join(f"从站 {slave.position}：{slave.state_error}"
                               for slave in slaves if slave.state_error))
        self.slaves = slaves


def al_state_reached(raw: int, target: EtherCatState | int) -> bool:
    return (raw & 0x0F) == int(target) and not (raw & 0x10)


def _remaining_timeout_us(deadline: float | None) -> int | None:
    if deadline is None:
        return None
    remaining = int((deadline - time.monotonic()) * 1_000_000)
    if remaining <= 0:
        raise StateTransitionTimeoutError("状态请求超时")
    return remaining


def _state_observation(
    info: SlaveInfo, raw: int | None, code: int | None, error: Exception | None = None,
) -> SlaveInfo:
    if error is None and raw is not None and (raw & 0x0F) not in {1, 2, 3, 4, 8}:
        error = StateValueError(f"AL 状态值无效：0x{raw:04X}")
    if error is None and raw is not None and code is not None:
        return replace(info, state=EtherCatState(raw & 0x0F), raw_state=raw, al_status=code,
                       state_error=None, state_error_kind=None, observed_al_status=code,
                       last_confirmed_state=EtherCatState(raw & 0x0F),
                       last_confirmed_raw_state=raw, last_confirmed_al_status=code)
    kind = ("invalid_state" if isinstance(error, StateValueError) else
            "link_disconnected" if isinstance(error, PassiveMediaDisconnected) else
            "no_response" if isinstance(error, PassiveNoResponse) else "read_failed")
    # Cached states remain useful for control bookkeeping, never as current observations.
    confirmed = info.state if not info.state_error and info.state is not EtherCatState.NONE else info.last_confirmed_state
    return replace(info, raw_state=raw, observed_al_status=code,
                   al_status=code if code is not None else info.al_status,
                   state_error=str(error), state_error_kind=kind,
                   last_confirmed_state=confirmed,
                   last_confirmed_raw_state=info.raw_state if not info.state_error else info.last_confirmed_raw_state,
                   last_confirmed_al_status=info.al_status if not info.state_error else info.last_confirmed_al_status)


@dataclass(slots=True)
class _StateRequest:
    timeout_us: int
    deadline: float
    target: EtherCatState
    phase: str = "read"
    position: int | None = None
    initial_states: dict[int, EtherCatState] = field(default_factory=dict)
    sources: dict[int, EtherCatState] = field(default_factory=dict)
    observed: dict[int, tuple[int, int]] = field(default_factory=dict)

    def begin(self, phase: str, target: EtherCatState, positions: tuple[int, ...]) -> None:
        self.phase, self.target = phase, target
        self.position = positions[0] if len(positions) == 1 else None
        self.sources = {
            position: EtherCatState(self.observed[position][0] & 0x0F)
            for position in positions if position in self.observed
            and (self.observed[position][0] & 0x0F) in {1, 2, 3, 4, 8}
        }

    def remaining_us(self) -> int:
        remaining = int((self.deadline - time.monotonic()) * 1_000_000)
        if remaining <= 0:
            raise StateTransitionTimeoutError(f"State request deadline reached during {self.phase}")
        return remaining


class StateRequestFailure(CommunicationError):
    """Keep the failed stage and its AL observations across a later refresh."""

    def __init__(self, request: _StateRequest, cause: Exception) -> None:
        observed = ", ".join(
            f"slave {position}: state=0x{raw:04X}, code=0x{code:04X}"
            for position, (raw, code) in request.observed.items()
        )
        elapsed_ms = int((time.monotonic() - request.deadline) * 1000 + request.timeout_us / 1000)
        super().__init__(
            f"{request.phase} ({request.target.label}), slave={request.position}, "
            f"budget={request.timeout_us // 1000} ms, elapsed={elapsed_ms} ms; {observed}: {cause}"
        )
        self.phase = request.phase
        self.position = request.position
        self.target = request.target
        self.initial_states = dict(request.initial_states)
        self.sources = dict(request.sources)
        self.observed = dict(request.observed)
        self.cause = cause
        self.timed_out = isinstance(cause, StateTransitionTimeoutError)
        self.read_failed = isinstance(cause, StateRegisterReadError)
        self.write_failed = isinstance(cause, AlControlWriteError)


# E252 reports ESC Type 0xAE. Its 0x0E00 Chip ID field may contain the
# original LAN9252/LAN9253 number or its own E252 id; the displayed model
# is still E252. Type 0xC0 remains the original Microchip parts.
_E252_ESC_TYPE = 0xAE
_E252_CHIP_IDS = {0x9252, 0x9253, 0xE252}


def _chip_from_identification_registers(
    esc_type: bytes,
    chip_id: bytes,
) -> tuple[str, str]:
    """Resolve the ESC using its authoritative identification registers."""
    if esc_type and esc_type[0] == 0x11:
        return "ET1100", "ET1100_COMPATIBLE"
    if esc_type and esc_type[0] == 0x91:
        return "F28P65", "F28P65"
    model = int.from_bytes(chip_id[:2], "little") if len(chip_id) >= 2 else None
    if esc_type and esc_type[0] == _E252_ESC_TYPE and model in _E252_CHIP_IDS:
        return "E252", "LAN9252_COMPATIBLE"
    if model == 0x9252:
        return "LAN9252", "LAN9252_COMPATIBLE"
    if model == 0x9253:
        return "LAN9253", "LAN9253_COMPATIBLE"
    return "Generic ESC", "GENERIC"


class EthercatBackend:
    """EtherCAT backend over the Rust bus process. Every method runs in EtherCatWorker."""

    def __init__(self) -> None:
        self.on_trace_connect: Callable[[str], None] | None = None
        self.events_ready: threading.Event | None = None
        self._passive: RustBusTransport | None = None
        self._adapter_name: str | None = None
        self._connected = False
        self.scan_link_up: bool | None = None
        self._slaves: list[SlaveInfo] = []

    @property
    def connected(self) -> bool:
        return self._connected

    def poll_events_with_session(self, limit: int) -> list[tuple[str, Any, int | None]]:
        channel = self._passive
        if not isinstance(channel, RustBusTransport):
            return []
        return channel.poll_events_with_session(limit)

    def set_event_session(self, session_id: int | None) -> None:
        channel = self._passive
        if isinstance(channel, RustBusTransport):
            channel.set_event_session(session_id)

    def clear_pending_events(self) -> None:
        channel = self._passive
        if isinstance(channel, RustBusTransport):
            channel.clear_events()

    def _sync_rust_slaves(self) -> None:
        channel = self._passive
        if isinstance(channel, RustBusTransport):
            channel.set_slaves(self._slaves)

    def enumerate_adapters(self) -> list[AdapterInfo]:
        hint = "无法获取网卡列表，请确认已安装 Npcap"
        try:
            return RustBusTransport.list_adapters()
        except PassiveDiscoveryError as exc:
            raise EnvironmentError(hint) from exc

    def probe_adapter(self, adapter_name: str) -> tuple[int, bool | None]:
        # Keep unselected buses out of discovery and station address assignment.
        channel = RustBusTransport(adapter_name)
        try:
            try:
                _, count = channel.brd(0x0000, 2)
            except PassiveMediaDisconnected:
                return 0, False
            except PassiveNoResponse:
                count = 0
            return count, channel.link_up() if not count else None
        finally:
            channel.close()

    def connect(self, adapter_name: str, allow_isolation: bool = False) -> bool:
        passive = RustBusTransport(adapter_name, True) if allow_isolation else RustBusTransport(adapter_name)
        if self.events_ready is not None:
            passive.events_ready = self.events_ready
        try:
            passive.open()
        except (ConnectionError, OSError, PassiveDiscoveryError) as exc:
            passive.close()
            if isinstance(exc, RustIsolationError):
                raise
            # The bus process loads this copy of Npcap, with or without WinPcap compatibility.
            installed = Path(os.environ["SystemRoot"], "System32", "Npcap", "wpcap.dll").exists()
            hint = "请检查网卡是否已启用，以及是否有管理员权限" if installed else "请先安装 Npcap"
            raise EnvironmentError(f"无法打开网卡，{hint}") from exc
        self._passive = passive
        self._adapter_name = adapter_name
        self._connected = True
        if self.events_ready is not None:
            # Events received during open become visible once _passive is assigned.
            self.events_ready.set()
        if self.on_trace_connect is not None:
            self.on_trace_connect(adapter_name)
        return allow_isolation and passive.isolated

    def disconnect(self) -> dict[str, Any] | None:
        result = None
        try:
            if self._passive is not None:
                result = self._passive.close()
        finally:
            self._passive = None
            self._adapter_name = None
            self._connected = False
            self._slaves = []
        return result

    def isolation_authorized(self) -> bool:
        return self._passive is not None and self._passive.isolation_authorized()

    def _require_connection(self) -> None:
        if not self._connected or self._passive is None:
            raise CommunicationError("Master is not connected")

    def check_write_topology(self, position: int | None) -> None:
        if isinstance(self._passive, RustBusTransport):
            self._passive.check_write_topology(position)
            return
        raise TopologyChangedError("总线拓扑已变化，请重新扫描")

    def scan(
        self, on_discovered: Callable[[list[SlaveInfo]], None] | None = None
    ) -> list[SlaveInfo]:
        self._require_connection()
        started = time.monotonic()
        stage = "prepare_channels"
        logger.info("Passive scan started: adapter=%s", self._adapter_name)
        try:
            if self._passive is None or self._adapter_name is None:
                raise CommunicationError("网卡未打开，请重新连接网卡")
            self._slaves = []
            self._sync_rust_slaves()
            stage = "discovery"
            channel = self._passive
            if isinstance(channel, RustBusTransport):
                channel.invalidate_topology()
            self.scan_link_up = None
            try:
                discovered = passive_discover(transport=self._passive)
                if not discovered:
                    self.scan_link_up = channel.link_up()
            except PassiveMediaDisconnected:
                logger.info("Passive scan link disconnected: adapter=%s", self._adapter_name)
                self.scan_link_up = False
                discovered = []
            except (PassiveDiscoveryError, OSError) as exc:
                raise CommunicationError(f"扫描从站失败：{exc}") from exc
            stage = "slave_info"
            slaves = [self._passive_info(item) for item in discovered]
            fingerprints = {}
            for item, info in zip(discovered, slaves, strict=True):
                fingerprint = {0x0000: item.esc_type}
                if item.configured_address is not None:
                    fingerprint[0x0010] = item.configured_address.to_bytes(2, "little")
                if item.pdi_type is not None:
                    fingerprint[0x0140] = bytes([item.pdi_type])
                if item.esc_hardware and info.register_family in {"LAN9252_COMPATIBLE", "LAN9253_COMPATIBLE"}:
                    fingerprint[0x0E00] = item.esc_hardware
                fingerprints[item.position] = fingerprint
            if isinstance(channel, RustBusTransport) and fingerprints:
                stage = "build_topology"
                addresses = channel.build_topology(list(fingerprints.values()))
                slaves = [
                    replace(slave, configured_address=address)
                    for slave, address in zip(slaves, addresses, strict=True)
                ]
            self._slaves = slaves
            self._sync_rust_slaves()
            for item, slave in zip(discovered, slaves, strict=True):
                logger.info("Passive scan slave: position=%d, raw_state=0x%04X, al_code=0x%04X, "
                            "configured_address=%s, sii_status=%s, scan_errors=%s, sii_error=%s",
                            item.position, item.state, item.al_status, slave.configured_address,
                            item.sii_status, item.scan_errors, item.sii_error)
            stage = "notify_discovered"
            if on_discovered is not None:
                on_discovered(list(self._slaves))
            logger.info("Passive scan finished: adapter=%s, count=%d, elapsed_ms=%.1f",
                        self._adapter_name, len(self._slaves), (time.monotonic() - started) * 1000)
            return list(self._slaves)
        except Exception:
            logger.exception("Passive scan failed: adapter=%s, stage=%s, elapsed_ms=%.1f",
                             self._adapter_name, stage, (time.monotonic() - started) * 1000)
            raise

    def _passive_info(self, item: PassiveSlave) -> SlaveInfo:
        try:
            state = EtherCatState(item.state & 0x0F)
        except ValueError:
            state = EtherCatState.NONE
        chip_model, family = _chip_from_identification_registers(item.esc_type, item.chip_id)
        info = SlaveInfo(
            item.position,
            item.name or f"Slave {item.position}",
            SlaveIdentity(*item.identity),
            state,
            item.al_status,
            item.sm_input_size,
            item.sm_output_size,
            configured_address=item.configured_address,
            chip_model=chip_model,
            register_family=family,
            raw_state=item.state,
            pdi_type=item.pdi_type,
            pdo_size_source="sm" if item.sm_input_size is not None or item.sm_output_size is not None else "unknown",
            esc_info=item.esc_info.hex(" ").upper() if item.esc_info else None,
            esc_hardware=item.esc_hardware.hex(" ").upper() if item.esc_hardware else None,
            eeprom_status=item.eeprom_status,
            eeprom_prefix=item.eeprom_prefix.hex(" ").upper() if item.eeprom_prefix else None,
            eeprom_prefix_error=item.eeprom_prefix_error,
            product_type=item.product_type,
            product_model=item.product_model,
            sii_status=item.sii_status,
            sii_error=item.sii_error,
            eeprom_capacity=item.eeprom_capacity,
            identity_valid=item.identity_valid,
            scan_errors=item.scan_errors,
            pdi_config=item.pdi_config,
            dl_status=item.dl_status,
            esc_config=item.esc_config,
            sync_latch_config=item.sync_latch_config,
        )
        read_errors = [error for error in item.scan_errors if "0x0130" in error or "0x0134" in error]
        raw = None if any("0x0130" in error for error in read_errors) else item.state
        code = None if any("0x0134" in error for error in read_errors) else item.al_status
        if read_errors or state is EtherCatState.NONE:
            info = replace(info, state_error="尚未取得有效状态读数")
        return _state_observation(info, raw, code, CommunicationError("；".join(read_errors)) if read_errors else None)

    def read_states(self, refresh_eeprom: bool = False, *, _request: _StateRequest | None = None) -> list[SlaveInfo]:
        self._require_connection()
        deadline = _request.deadline if _request is not None else None
        if not self._slaves:
            return []
        if self._passive is not None and self._slaves:
            try:
                self._sync_rust_slaves()
                originals: list[SlaveInfo] = []
                states: list[SlaveInfo] = []
                for index in range(len(self._slaves)):
                    raw_state = al_code = None
                    read_error = None
                    for attempt in range(3):
                        info = self._slaves[index]
                        raw_state = al_code = None
                        try:
                            raw, raw_wkc = self._passive.aprd(info.position, 0x0130, 2, _remaining_timeout_us(deadline))
                            raw_state = int.from_bytes(raw, "little") if raw_wkc == 1 and len(raw) == 2 else None
                            code, code_wkc = self._passive.aprd(info.position, 0x0134, 2, _remaining_timeout_us(deadline))
                            al_code = int.from_bytes(code, "little") if code_wkc == 1 and len(code) == 2 else None
                            if raw_wkc != 1 or code_wkc != 1 or len(raw) != 2 or len(code) != 2:
                                error_type = PassiveNoResponse if raw_wkc == 0 or code_wkc == 0 else StateRegisterReadError
                                raise error_type(f"读取从站状态无应答（AL 状态 WKC={raw_wkc}，AL 状态码 WKC={code_wkc}）")
                            if (raw_state & 0x0F) not in {1, 2, 3, 4, 8}:
                                raise StateValueError(f"AL 状态值无效：0x{raw_state:04X}")
                            break
                        except StateTransitionTimeoutError:
                            raise
                        except (CommunicationError, PassiveDiscoveryError, OSError) as exc:
                            if attempt == 2:
                                read_error = exc
                                break
                            remaining = _remaining_timeout_us(deadline)
                            time.sleep(0.02 if remaining is None else min(0.02, remaining / 1_000_000))
                    originals.append(info)
                    states.append(_state_observation(info, raw_state, al_code, read_error))
                states = [self._sm_info(info, deadline=deadline) for info in states]
                if refresh_eeprom:
                    states = [self._refresh_eeprom_registers(info) for info in states]
                if isinstance(self._passive, RustBusTransport):
                    self._passive.merge_state_refresh(originals, states)
                else:
                    self._slaves = list(states)
                if any(info.state_error for info in states):
                    raise StateReadFailure(states)
                return states
            except (StateReadFailure, StateTransitionTimeoutError):
                raise
            except Exception as exc:
                raise CommunicationError(f"读取从站状态失败：{exc}") from exc
        raise CommunicationError("无法读取从站状态：网卡未打开")

    def update_eeprom_info(self, position: int, **changes: Any) -> SlaveInfo:
        info = replace(self._slaves[position - 1], **changes)
        self._slaves[position - 1] = self._refresh_eeprom_registers(info)
        self._sync_rust_slaves()
        return self._slaves[position - 1]

    def _refresh_eeprom_registers(self, info: SlaveInfo) -> SlaveInfo:
        values = {}
        errors = {}
        for address in (0x0502, 0x0110, 0x0140, 0x0150):
            try:
                values[address] = self._read_passive_register(info.position, address, 2, traversal=True)
            except CommunicationError as exc:
                values[address] = None
                errors[address] = str(exc)
        pdi, config = values[0x0140], values[0x0150]
        other_errors = tuple(error for error in info.scan_errors
                             if not any(f"0x{address:04X}" in error for address in values))
        return replace(info, eeprom_status=values[0x0502], eeprom_status_error=errors.get(0x0502),
                       scan_errors=other_errors + tuple(errors.values()),
                       dl_status=values[0x0110], pdi_type=None if pdi is None else pdi & 0xff,
                       esc_config=None if pdi is None else pdi >> 8,
                       pdi_config=None if config is None else config & 0xff,
                       sync_latch_config=None if config is None else config >> 8)

    def probe_states(self) -> list[SlaveInfo]:
        self._require_connection()
        if self._passive is None:
            raise CommunicationError("网卡未打开，请重新连接网卡")
        states = []
        for info in self._slaves:
            raw = code = None
            try:
                # One read-only frame per slave; never initialize the bus or retry a probe.
                values = self._passive.read_many(
                    0x01, 1 - info.position, [(0x0130, 2), (0x0134, 2)], 2000
                )
                if len(values) != 2:
                    raise StateRegisterReadError("读取从站状态异常")
                raw = int.from_bytes(values[0][0], "little") if values[0][1] == 1 and len(values[0][0]) == 2 else None
                code = int.from_bytes(values[1][0], "little") if values[1][1] == 1 and len(values[1][0]) == 2 else None
                if any(wkc != 1 or len(data) != 2 for data, wkc in values):
                    error_type = PassiveNoResponse if any(wkc == 0 for _, wkc in values) else StateRegisterReadError
                    raise error_type(f"读取从站状态无应答（AL 状态 WKC={values[0][1]}，AL 状态码 WKC={values[1][1]}）")
                states.append(_state_observation(info, raw, code))
            except (CommunicationError, PassiveDiscoveryError, OSError) as exc:
                states.append(_state_observation(info, raw, code, exc))
        self._slaves = states
        self._sync_rust_slaves()
        return list(states)

    def _read_passive_register(
        self, position: int, address: int, size: int, *, deadline: float | None = None,
        traversal: bool = False,
    ) -> int:
        if self._passive is None:
            raise CommunicationError("网卡未打开，请重新连接网卡")
        try:
            read = (
                self._passive.station_read
                if isinstance(self._passive, RustBusTransport) and not traversal
                else self._passive.aprd
            )
            data, wkc = read(position, address, size, _remaining_timeout_us(deadline))
        except RustStationAddressError:
            raise
        except PassiveDiscoveryError as exc:
            _remaining_timeout_us(deadline)
            raise StateRegisterReadError(f"从站 {position} 寄存器 0x{address:04X} 读取失败：{exc}") from exc
        if wkc != 1 or len(data) != size:
            raise StateRegisterReadError(f"从站 {position} 寄存器 0x{address:04X} 读取 WKC 无效")
        return int.from_bytes(data, "little")

    def _sm_info(self, info: SlaveInfo, *, deadline: float | None = None) -> SlaveInfo:
        try:
            count = min(self._read_passive_register(info.position, 0x0005, 1, deadline=deadline, traversal=True), 16)
            data = (self._read_passive_register(info.position, 0x0800, count * 8, deadline=deadline, traversal=True)
                    .to_bytes(count * 8, "little")) if count else b""
            inputs, outputs = _sm_sizes(data) if count else (0, 0)
        except StateTransitionTimeoutError:
            raise
        except CommunicationError:
            return info
        return replace(info, input_size=inputs, output_size=outputs,
                       pdo_size_source="sm")

    def _mailbox_ready(self, position: int, deadline: float | None) -> bool:
        data = self._read_passive_register(position, 0x0800, 16, deadline=deadline).to_bytes(16, "little")
        return all(
            int.from_bytes(data[offset + 2:offset + 4], "little") > 0 and data[offset + 6] & 1
            for offset in (0, 8)
        )

    def _configure_passive_mailbox(self, position: int, deadline: float) -> None:
        assert self._passive is not None
        mailbox = self._passive.read_mailbox_sm_config(position, deadline)
        if mailbox:
            # The SM must be disabled before changing its start, length or control.
            self._passive.apwr(position, 0x0806, b"\0", _remaining_timeout_us(deadline))
            self._passive.apwr(position, 0x080E, b"\0", _remaining_timeout_us(deadline))
            self._passive.apwr(position, 0x0800, mailbox, _remaining_timeout_us(deadline))
        self._passive.apwr(position, 0x0500, b"\x01", _remaining_timeout_us(deadline))

    def _read_al(
        self, position: int, request: _StateRequest | None = None, *, deadline: float | None = None,
    ) -> tuple[int, int]:
        if request is not None:
            request.position = position
            deadline = request.deadline
        raw = self._read_passive_register(position, 0x0130, 2, deadline=deadline, traversal=True)
        code = self._read_passive_register(position, 0x0134, 2, deadline=deadline, traversal=True)
        if request is not None:
            request.observed[position] = (raw, code)
        if (raw & 0x0F) not in {1, 2, 3, 4, 8}:
            raise StateValueError(f"从站 {position} AL 状态值无效：0x{raw:04X}")
        if request is not None:
            request.initial_states.setdefault(position, EtherCatState(raw & 0x0F))
            request.sources.setdefault(position, EtherCatState(raw & 0x0F))
            request.observed[position] = (raw, code)
        return raw, code

    def _wait_al_control_ready(
        self, position: int, esc_config: int, deadline: float, request: _StateRequest | None = None,
        *, expected: EtherCatState | None = None,
    ) -> bool:
        if esc_config & 1:
            return True
        # AL Control is a PDI mailbox. Only the PDI can release its pending event.
        while self._read_passive_register(position, 0x0220, 2, deadline=deadline) & 1:
            raw, code = self._read_al(position, request, deadline=deadline)
            if expected is not None and al_state_reached(raw, expected):
                return False  # An earlier request already reached the desired state.
            if time.monotonic() >= deadline:
                raise StateTransitionTimeoutError(
                    f"从站 {position} AL 控制等待 PDI 处理超时"
                    f"（AL 状态 0x{raw:04X}，AL 状态码 0x{code:04X}）"
                )
            time.sleep(min(0.001, max(0, deadline - time.monotonic())))
        return True

    def _write_al_control(
        self, position: int, control: int, expected: EtherCatState, deadline: float, esc_config: int,
        *, _request: _StateRequest | None = None, always_write: bool = False,
    ) -> None:
        assert self._passive is not None
        if _request is not None:
            _request.begin("acknowledgement" if control & 0x10 else "transition", expected, (position,))
        if not self._wait_al_control_ready(
            position, esc_config, deadline, _request, expected=None if always_write or control & 0x10 else expected,
        ):
            return
        try:
            self._passive.apwr(position, 0x0120, control.to_bytes(2, "little"), _remaining_timeout_us(deadline))
        except (RustStationAddressError, RustNotSent):
            raise
        except PassiveDiscoveryError as exc:
            _remaining_timeout_us(deadline)
            raise AlControlWriteError(f"从站 {position} AL Control 写入失败：{exc}") from exc
        while True:
            raw, code = self._read_al(position, _request, deadline=deadline)
            if al_state_reached(raw, expected):
                return
            detail = (
                f"从站 {position} 请求 {expected.label} 失败"
                f"（AL 状态 0x{raw:04X}，AL 状态码 0x{code:04X}）"
            )
            if not control & 0x10 and raw & 0x10:
                raise CommunicationError(detail)
            if time.monotonic() >= deadline:
                raise StateTransitionTimeoutError(detail)
            time.sleep(min(0.001, max(0, deadline - time.monotonic())))

    @staticmethod
    def _apply_rust_error_observation(
        request: _StateRequest | None, position: int, exc: Exception,
    ) -> None:
        if request is None:
            return
        previous = request.observed.get(position)
        raw = getattr(exc, "al_status", None)
        code = getattr(exc, "al_code", None)
        if raw is None and code is not None:
            raw = (previous[0] if previous is not None else 0) | 0x10
        if raw is None and previous is not None:
            raw = previous[0]
        if code is None and previous is not None:
            code = previous[1]
        if raw is not None:
            request.observed[position] = (int(raw), int(code or 0))

    def _apply_rust_state_result(
        self, position: int, result: dict[str, Any], request: _StateRequest | None,
    ) -> None:
        raw = int(result.get("al_status", 0))
        code = int(result.get("al_code", 0))
        low = raw & 0x0F
        for index, info in enumerate(self._slaves):
            if info.position != position:
                continue
            state = EtherCatState(low) if low in {1, 2, 3, 4, 8} else info.state
            self._slaves[index] = replace(
                info,
                input_size=result.get("input_size", info.input_size),
                output_size=result.get("output_size", info.output_size),
                pdo_size_source="mapped" if "output_size" in result else info.pdo_size_source,
                state=state,
                raw_state=raw,
                al_status=code,
                observed_al_status=code,
                state_error=None,
                state_error_kind=None,
                last_confirmed_state=state,
                last_confirmed_raw_state=raw,
                last_confirmed_al_status=code,
            )
            break
        if request is not None:
            request.observed[position] = (raw, code)
        self._sync_rust_slaves()

    def _rust_python_state(
        self, position: int, state: EtherCatState, request: _StateRequest,
    ) -> None:
        deadline = request.deadline
        positions = (position,)
        request.begin("read", state, positions)
        raw, _ = self._read_al(position, request)
        config = self._read_passive_register(position, 0x0141, 1, deadline=deadline)
        configure_mailbox = (
            state is EtherCatState.PRE_OP and not config & 1
            and (raw & 0x0F) == EtherCatState.INIT and not self._mailbox_ready(position, deadline)
        )
        if configure_mailbox or not al_state_reached(raw, state):
            request.begin("transition", state, positions)
            self._wait_al_control_ready(position, config, deadline, request, expected=state)
            request.remaining_us()
            if configure_mailbox or not al_state_reached(request.observed[position][0], state):
                self._invalidate_mapping()
                if not config & 1:
                    raw = self._read_passive_register(position, 0x0130, 2, deadline=deadline)
                    if raw & 0x10:
                        self._write_al_control(
                            position, (raw & 0x0F) | 0x10, EtherCatState(raw & 0x0F),
                            deadline, config, _request=request,
                        )
                if configure_mailbox:
                    request.begin("initialization", state, positions)
                    self._configure_passive_mailbox(position, deadline)
                self._write_al_control(
                    position, int(state), state, deadline, config, _request=request, always_write=configure_mailbox,
                )
        request.begin("refresh", state, tuple(request.observed))
        self.read_states(_request=request)

    def _rust_request_state(
        self,
        position: int | None,
        state: EtherCatState,
        cycle_period_ms: int,
        _request: _StateRequest,
        sync: dict[str, dict[str, Any]] | None = None,
    ) -> list[SlaveInfo]:
        channel = self._passive
        if channel is None or not self._slaves:
            raise CommunicationError("未发现可用于状态请求的从站")
        if not isinstance(channel, RustBusTransport):
            raise CommunicationError("当前无法请求该状态，请先扫描从站")
        deadline = _request.deadline
        positions = tuple(range(1, len(self._slaves) + 1)) if position is None else (position,)
        if cycle_period_ms not in {2, 4, 10, 20, 50}:
            raise ValueError("cycle_period_ms must be one of 2, 4, 10, 20, or 50")
        for target_position in positions:
            if not 1 <= target_position <= len(self._slaves):
                raise CommunicationError(f"从站 {target_position} 不可用")
        _request.begin("read", state, positions)
        for target_position in positions:
            _request.position = target_position
            raw, _code = self._read_al(target_position, _request, deadline=deadline)
            low = raw & 0x0F
            current = EtherCatState(low) if low in {1, 2, 3, 4, 8} else EtherCatState.NONE
            needs_rust = state in (EtherCatState.SAFE_OP, EtherCatState.OP) or current in (
                EtherCatState.SAFE_OP, EtherCatState.OP,
            )
            if not needs_rust:
                self._rust_python_state(target_position, state, _request)
                continue
            if state in (EtherCatState.SAFE_OP, EtherCatState.OP) and current is EtherCatState.INIT:
                self._rust_python_state(target_position, EtherCatState.PRE_OP, _request)
            _request.begin("transition", state, (target_position,))
            _request.position = target_position
            remaining_us = _remaining_timeout_us(deadline)
            station_sync = sync.get(str(target_position)) if sync is not None else None
            try:
                result = channel.request_state(
                    target_position, int(state), cycle_period_ms, remaining_us,
                    **({"sync": station_sync} if station_sync is not None else {}),
                )
            except RustTransitionTimeout as exc:
                self._apply_rust_error_observation(_request, target_position, exc)
                raise StateTransitionTimeoutError(str(exc)) from exc
            except PassiveDiscoveryError as exc:
                self._apply_rust_error_observation(_request, target_position, exc)
                raise
            self._apply_rust_state_result(target_position, result, _request)
        return list(self._slaves)

    def request_state(
        self,
        position: int | None,
        state: EtherCatState,
        timeout_us: int,
        *,
        cycle_period_ms: int = 20,
        sync: dict[str, dict[str, Any]] | None = None,
    ) -> list[SlaveInfo]:
        request = _StateRequest(timeout_us, time.monotonic() + timeout_us / 1_000_000, state)
        try:
            return self._rust_request_state(position, state, cycle_period_ms, request, sync)
        except (RustStationAddressError, RustNotSent):
            raise
        except Exception as exc:
            raise StateRequestFailure(request, exc) from exc

    def force_stop_cycle(
        self, failed: dict[int, Exception], timeout_us: int, deadline: float | None = None,
    ) -> tuple[list[SlaveInfo], list[int], dict[int, int]]:
        channel = self._passive
        assert channel is not None
        channel.cycle_stop()
        unconfirmed = []
        rejected = {}
        for position, failure in failed.items():
            cause = failure.cause if isinstance(failure, StateRequestFailure) else failure
            if isinstance(cause, RustAlError):
                # The request's observations can still contain the pre-write OP state.
                raw = getattr(cause, "al_status", None)
                code = getattr(cause, "al_code", None)
                if raw is not None and code is not None and raw & 0x10 and (raw & 0x0F) in {1, 2, 3, 4, 8}:
                    self._slaves[position - 1] = _state_observation(self._slaves[position - 1], raw, code)
                    rejected[position] = code
                    continue
            if isinstance(failure, TopologyChangedError):
                try:
                    remaining = _remaining_timeout_us(deadline)
                    budget = min(timeout_us, remaining) if remaining is not None else timeout_us
                    status = channel.stop_station(position, budget)
                except (PassiveDiscoveryError, StateTransitionTimeoutError) as exc:
                    logger.warning("Unable to confirm SAFEOP for slave %d: %s", position, exc)
                else:
                    self._apply_rust_state_result(position, status, None)
                    if not al_state_reached(status["al_status"], EtherCatState.SAFE_OP):
                        unconfirmed.append(position)
                    continue
            info = self._slaves[position - 1]
            self._slaves[position - 1] = _state_observation(
                info, None, None, PassiveNoResponse(f"从站 {position} 状态未确认"),
            )
            unconfirmed.append(position)
        return list(self._slaves), unconfirmed, rejected

    def clear_error(self, position: int, timeout_us: int) -> list[SlaveInfo]:
        if self._passive is None or not self._slaves:
            raise CommunicationError("网卡未打开，请先扫描总线")
        if not 1 <= position <= len(self._slaves):
            raise CommunicationError(f"从站 {position} 不可用")
        deadline = time.monotonic() + timeout_us / 1_000_000
        esc_config = self._read_passive_register(position, 0x0141, 1, deadline=deadline)
        raw = self._read_passive_register(position, 0x0130, 2, deadline=deadline)
        if raw & 0x10:
            try:
                state = EtherCatState(raw & 0x0F)
            except ValueError as exc:
                raise CommunicationError(f"从站 {position} AL 状态无法确认（0x{raw:04X}）") from exc
            control = int(state) if esc_config & 1 else int(state) | 0x10
            self._write_al_control(position, control, state, deadline, esc_config)
        return self.read_states()

    def reconfig(self, position: int, timeout_us: int) -> bool:
        return self.reconfig_with_result(position, timeout_us).succeeded

    def reconfig_with_result(self, position: int, timeout_us: int) -> ReconfigResult:
        if not any(info.position == position for info in self._slaves) or self._passive is None:
            raise CommunicationError(f"从站 {position} 不可用，请重新扫描")
        deadline = time.monotonic() + timeout_us / 1_000_000
        config = self._read_passive_register(position, 0x0141, 1, deadline=deadline)
        raw, _ = self._read_al(position, deadline=deadline)
        original = EtherCatState(raw & 0x0F)
        target = min(original, EtherCatState.PRE_OP)
        notice = None
        restore_safe_op = original in (EtherCatState.SAFE_OP, EtherCatState.OP)
        if restore_safe_op:
            target = EtherCatState.SAFE_OP
        elif original is EtherCatState.BOOT:
            notice = "从站原为 BOOT，本次重新配置使用标准邮箱，已停在 PREOP"

        self._invalidate_mapping()
        if raw & 0x10 and not config & 1:
            self._write_al_control(position, int(original) | 0x10, original, deadline, config)
        self._write_al_control(
            position, int(EtherCatState.INIT), EtherCatState.INIT, deadline, config, always_write=True,
        )
        if target in (EtherCatState.PRE_OP, EtherCatState.SAFE_OP):
            self._configure_passive_mailbox(position, deadline)
            self._write_al_control(position, int(EtherCatState.PRE_OP), EtherCatState.PRE_OP, deadline, config)
        if restore_safe_op:
            channel = self._passive
            assert isinstance(channel, RustBusTransport)
            try:
                result = channel.request_state(
                    position, int(EtherCatState.SAFE_OP), 10, _remaining_timeout_us(deadline),
                )
            except RustNotSent:
                raise
            except (PassiveDiscoveryError, ValueError) as exc:
                raise self._normalize_error(exc, "重新配置") from exc
            self._apply_rust_state_result(position, result, None)
        return ReconfigResult(True, target, notice)

    @staticmethod
    def _normalize_error(exc: Exception, operation: str) -> Exception:
        if isinstance(exc, (
            RustNotSent, RustUnconfirmed, RustTransitionTimeout, RustAlError, RustLayoutError,
            RustUnsupportedLayoutError, RustNotInCycle, RustOutputLength, RustNotConfigured,
        )):
            wrapped = type(exc)(str(exc))
            for key in ("kind", "position", "from_state", "to_state", "al_status", "al_code", "detail"):
                if hasattr(exc, key):
                    setattr(wrapped, key, getattr(exc, key))
            return wrapped
        if isinstance(exc, RustStationAddressError):
            position = getattr(exc, "position", None)
            if position is not None:
                return TopologyChangedError(f"无法确认从站 {position} 的站地址，请重新扫描")
            return TopologyChangedError(str(exc))
        abort = getattr(exc, "abort_code", None)
        desc = getattr(exc, "desc", None) or getattr(exc, "message", None) or str(exc)
        suffix = f"（0x{abort:08X}）" if abort is not None else ""
        error = CommunicationError(f"{operation}失败{suffix}：{desc}")
        error.__cause__ = exc
        return error

    def _rust_coe_channel(self, position: int) -> RustBusTransport:
        channel = self._passive
        assert isinstance(channel, RustBusTransport)
        if not any(slave.position == position for slave in self._slaves):
            raise CommunicationError(f"从站 {position} 未扫描，请先扫描总线")
        raw, _ = self._read_al(position)
        state = EtherCatState(raw & 0x0F)
        if state not in (EtherCatState.PRE_OP, EtherCatState.SAFE_OP, EtherCatState.OP):
            raise CommunicationError(f"从站 {position} 处于 {state.label}，请先将它切换到 PREOP")
        return channel

    def sdo_read(self, position: int, index: int, subindex: int, size: int = 0) -> bytes:
        channel = self._rust_coe_channel(position)
        try:
            return channel.sdo_read(position, index, subindex, size)
        except (PassiveDiscoveryError, ValueError) as exc:
            raise self._normalize_error(exc, f"读取 SDO 0x{index:04X}:{subindex:02X}") from exc

    def sdo_write(self, position: int, index: int, subindex: int, data: bytes) -> None:
        rust_channel = self._rust_coe_channel(position)
        if 0x1600 <= index <= 0x1BFF or index in (0x1C12, 0x1C13):
            self._invalidate_mapping()
        operation = f"写入 SDO 0x{index:04X}:{subindex:02X}"
        try:
            rust_channel.sdo_write(position, index, subindex, data)
        except (PassiveDiscoveryError, ValueError) as exc:
            raise self._normalize_error(exc, operation) from exc

    def read_coe_dictionary(self, position: int) -> list[dict[str, Any]]:
        channel = self._rust_coe_channel(position)
        try:
            return channel.read_coe_dictionary(position)
        except (RustCoeInfoUnavailable, RustCoeUnsupported):
            raise
        except (PassiveDiscoveryError, ValueError) as exc:
            raise self._normalize_error(exc, "读取对象字典") from exc

    def read_coe_entry_descriptions(
        self, position: int, entries: list[dict[str, int]], objects: list[int] | None = None,
    ) -> dict[str, Any]:
        channel = self._rust_coe_channel(position)
        try:
            return channel.read_coe_entry_descriptions(position, entries, objects)
        except (RustCoeInfoUnavailable, RustCoeUnsupported):
            raise
        except (PassiveDiscoveryError, ValueError) as exc:
            raise self._normalize_error(exc, "读取对象条目描述") from exc

    def sdo_read_batch(self, position: int, items: list[dict[str, int]]) -> list[dict[str, bytes | str]]:
        channel = self._rust_coe_channel(position)
        try:
            return channel.sdo_read_batch(position, items)
        except (PassiveDiscoveryError, ValueError) as exc:
            raise self._normalize_error(exc, "读取对象值") from exc

    def sm_expectations(self, position: int, mailbox_ready: bool) -> list[list[int | None]]:
        try:
            return self._passive.sm_expectations(position, mailbox_ready)
        except PassiveDiscoveryError as exc:
            if getattr(exc, "kind", None) != "failed":
                raise self._normalize_error(exc, "读取同步管理器配置") from exc
            logger.warning("Slave %s SII unavailable: %s", position, exc)
            return []

    def read_pdo_mapping(self, position: int, direction: PdoDirection) -> list[PdoEntry]:
        channel = self._passive
        if not isinstance(channel, RustBusTransport):
            raise CommunicationError(f"从站 {position} 未扫描，请先扫描总线")
        if not any(info.position == position for info in self._slaves):
            raise CommunicationError(f"从站 {position} 未扫描，请先扫描总线")
        try:
            layout = channel.process_layout(position)
        except RustNotConfigured:
            layout = None
        except RustNotSent:
            raise
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, "读取 PDO 映射") from exc
        if layout is not None:
            section = layout.get("outputs" if direction is PdoDirection.RX else "inputs") or {}
            return [
                PdoEntry(
                    direction,
                    int(entry["pdo_index"]),
                    int(entry["index"]),
                    int(entry["subindex"]),
                    int(entry["bit_length"]),
                    int(entry["bit_offset"]),
                )
                for entry in section.get("entries", [])
            ]
        assignment = 0x1C12 if direction is PdoDirection.RX else 0x1C13
        count = int.from_bytes(self.sdo_read(position, assignment, 0), "little")
        result: list[PdoEntry] = []
        bit_offset = 0
        for assign_sub in range(1, count + 1):
            pdo_index = int.from_bytes(self.sdo_read(position, assignment, assign_sub), "little")
            entry_count = int.from_bytes(self.sdo_read(position, pdo_index, 0), "little")
            for entry_sub in range(1, entry_count + 1):
                value = int.from_bytes(self.sdo_read(position, pdo_index, entry_sub), "little")
                index, subindex, bits = (value >> 16) & 0xFFFF, (value >> 8) & 0xFF, value & 0xFF
                result.append(PdoEntry(direction, pdo_index, index, subindex, bits, bit_offset))
                bit_offset += bits
        return result

    def _invalidate_mapping(self) -> None:
        self._slaves[:] = [
            replace(info, pdo_size_source="cache")
            if info.pdo_size_source == "mapped" else info
            for info in self._slaves
        ]

    def _output_channel(self, position: int) -> RustBusTransport:
        channel = self._passive
        if not isinstance(channel, RustBusTransport):
            raise CommunicationError(f"从站 {position} 不可用")
        if not any(info.position == position for info in self._slaves):
            raise CommunicationError(f"从站 {position} 不可用")
        return channel

    def set_curve(self, revision: int, variables: list[dict[str, Any]]) -> None:
        if not isinstance(self._passive, RustBusTransport):
            raise CommunicationError("请先连接网卡")
        self._passive.set_curve(revision, variables)

    def set_output(self, position: int, data: bytes) -> None:
        channel = self._output_channel(position)
        try:
            channel.set_output(position, bytes(data))
        except (RustNotSent, RustNotInCycle, RustOutputLength):
            raise
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, "写入输出") from exc

    def set_output_entry(self, position: int, bit_offset: int, bit_length: int, value: str) -> bytes:
        channel = self._output_channel(position)
        try:
            result = channel.set_output_entry(position, bit_offset, bit_length, value)
        except (RustNotSent, RustNotInCycle, RustOutputLength):
            raise
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, "写入输出") from exc
        return bytes.fromhex(result["data"])

    def eeprom_read_block(
        self, position: int, word_address: int, byte_count: int
    ) -> EepromReadback:
        if byte_count <= 0 or byte_count % 2:
            raise ValueError("EEPROM read length must be a positive whole-word size")
        validate_eeprom_range(word_address, byte_count)
        self._require_connection()
        if self._passive is not None and self._slaves:
            if not 1 <= position <= len(self._slaves):
                raise CommunicationError(f"从站 {position} 不可用")
            status: int | None = None
            try:
                data = self._passive.eeprom_read(position, word_address, byte_count // 2)
                if len(data) != byte_count:
                    raise CommunicationError("EEPROM 数据读取不完整")
                status = self._read_passive_register(position, 0x0502, 2)
                return EepromReadback(data, 1, status)
            except RustStationAddressError:
                raise
            except (PassiveDiscoveryError, CommunicationError) as exc:
                try:
                    status = self._read_passive_register(position, 0x0502, 2)
                except CommunicationError:
                    pass
                raise self._normalize_error(
                    exc,
                    f"读取 EEPROM 字地址 0x{word_address:04X}"
                    f"（0x0502={f'0x{status:04X}' if status is not None else '未知'}）",
                ) from exc
        raise CommunicationError("未发现可用于 EEPROM 读取的从站")

    def eeprom_read_checked(self, position: int, word_address: int) -> EepromReadback:
        return self.eeprom_read_block(position, word_address, 4)

    def eeprom_read(self, position: int, word_address: int) -> bytes:
        return self.eeprom_read_checked(position, word_address).data

    def eeprom_write(self, position: int, word_address: int, data: bytes) -> None:
        if len(data) != 2:
            raise ValueError("EEPROM writes are exactly one 16-bit word")
        validate_eeprom_range(word_address, len(data))
        self._require_connection()
        if self._passive is not None and self._slaves:
            if not 1 <= position <= len(self._slaves):
                raise CommunicationError(f"从站 {position} 不可用")
            try:
                self._passive.eeprom_write(position, word_address, bytes(data))
            except PassiveDiscoveryError as exc:
                raise self._normalize_error(exc, f"写入 EEPROM 字地址 0x{word_address:04X}") from exc
            return
        raise CommunicationError("未发现可用于 EEPROM 写入的从站")

    def bus_topology(self) -> dict[str, Any]:
        self._require_connection()
        if not self._slaves:
            return {"slaves": []}
        try:
            return self._passive.bus_topology()
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, "读取总线拓扑") from exc

    def frame_stats(self) -> dict[str, Any]:
        self._require_connection()
        try:
            return self._passive.frame_stats()
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, "读取主站帧统计") from exc

    def clear_frame_stats(self) -> dict[str, Any]:
        self._require_connection()
        try:
            return self._passive.clear_frame_stats()
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, "清零主站帧统计") from exc

    def register_read(self, position: int, address: int, size: int, timeout_us: int) -> bytes:
        if not 1 <= size <= 256 or not 0 <= address <= 0xFFFF or address + size > 0x10000:
            raise ValueError("Register range is invalid")
        self._require_connection()
        if self._passive is None or not 1 <= position <= len(self._slaves):
            raise CommunicationError(f"从站 {position} 不可用")
        try:
            read = self._passive.station_read if isinstance(self._passive, RustBusTransport) else self._passive.aprd
            data, wkc = read(position, address, size, timeout_us)
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, f"读取 0x{address:04X}") from exc
        if wkc != 1 or len(data) != size:
            raise CommunicationError(f"读取 0x{address:04X} 失败（WKC={wkc}）")
        return data

    def register_read_many(self, position: int, requests: list[tuple[int, int]], timeout_us: int) -> list[RegisterRead]:
        """Read independent registers in one positional EtherCAT frame."""
        self._require_connection()
        if self._passive is None or not 1 <= position <= len(self._slaves):
            raise CommunicationError(f"从站 {position} 不可用，请重新扫描")
        started = time.perf_counter()
        try:
            if isinstance(self._passive, RustBusTransport):
                replies = self._passive.station_read_many(position, requests, timeout_us)
            else:
                replies = self._passive.read_many(0x01, 1 - position, requests, timeout_us)
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, "读取寄存器") from exc
        elapsed = (time.perf_counter() - started) * 1000
        timestamp = time.time()
        return [RegisterRead(position, address, data, wkc, elapsed, timestamp)
                for (address, _size), (data, wkc) in zip(requests, replies, strict=True)]

    def esc_reset(self, position: int) -> None:
        self._require_connection()
        if self._passive is None or not 1 <= position <= len(self._slaves):
            raise CommunicationError(f"从站 {position} 不可用，请重新扫描")
        try:
            self._passive.esc_reset(position)
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, "写入 0x0040") from exc

    def register_write_raw(self, position: int, address: int, data: bytes, timeout_us: int) -> int:
        """Send one positional write and retain its WKC, including zero responses."""
        if not 1 <= len(data) <= 256 or not 0 <= address < address + len(data) <= 0x10000:
            raise ValueError("Register range is invalid")
        self._require_connection()
        if self._passive is None or not 1 <= position <= len(self._slaves):
            raise CommunicationError(f"从站 {position} 不可用，请重新扫描")
        if address < 0x0900 and address + len(data) > 0x0600:
            self._invalidate_mapping()
        try:
            return self._passive.write(0x02, 1 - position, address, bytes(data), timeout_us)
        except RustNotSent:
            raise
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, f"写入 0x{address:04X}") from exc

    def register_write(self, position: int, address: int, data: bytes, timeout_us: int) -> None:
        if not data or not 0 <= address <= 0xFFFF or address + len(data) > 0x10000:
            raise ValueError("Register range is invalid")
        if address < 0x0900 and address + len(data) > 0x0600:
            self._invalidate_mapping()
        self._require_connection()
        if self._passive is None or not 1 <= position <= len(self._slaves):
            raise CommunicationError(f"从站 {position} 不可用")
        try:
            self._passive.apwr(position, address, bytes(data), timeout_us)
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, f"写入 0x{address:04X}") from exc
