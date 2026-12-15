from __future__ import annotations

import ctypes.util
import logging
import time
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Any

from ..al_status import al_status_info
from ..models import (
    AdapterInfo,
    EtherCatState,
    ObjectDictionaryEntry,
    PdoDirection,
    PdoEntry,
    ProcessDataSnapshot,
    RegisterRead,
    SlaveIdentity,
    SlaveInfo,
)
from ..sii.parser import SiiParser, validate_eeprom_range
from .base import (
    DEFAULT_STATE_TRANSITION_TIMEOUT_US,
    CommunicationError,
    EepromReadback,
    EnvironmentError,
    TopologyChangedError,
)
from .passive_discovery import (
    NpcapEthercatTransport,
    PassiveDiscoveryError,
    PassiveMediaDisconnected,
    PassiveNoResponse,
    PassiveSlave,
    _sm_sizes,
    decode_native_text,
)
from .passive_discovery import discover as passive_discover
from .rust_bus import (
    RustAlError,
    RustBusTransport,
    RustLayoutError,
    RustNotConfigured,
    RustNotInCycle,
    RustNotSent,
    RustOutputLength,
    RustStationAddressError,
    RustTransitionTimeout,
    RustUnconfirmed,
    RustUnsupportedLayoutError,
    rust_bus_enabled,
)

# Discovery must remain bounded when a slave does not implement an optional
# ESC register.  EtherCAT round trips are normally below 1 ms; 2 ms leaves
# room for a loaded Windows host without allowing one probe to consume the
# whole scan deadline.
DISCOVERY_FPRD_TIMEOUT_US = 2_000
WRITE_TOPOLOGY_TIMEOUT_US = 60_000
logger = logging.getLogger(__name__)


class AlControlWriteError(CommunicationError):
    """The master could not confirm the AL Control write."""


class BusInitializationRequired(CommunicationError):
    """The requested single-slave operation requires whole-bus configuration."""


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


def _decode_adapter_description(value: object) -> str:
    if isinstance(value, bytes):
        return decode_native_text(value)
    return str(value)


def _chip_from_register(
    raw: bytes,
    *,
    fmmu_count: int | None = None,
    sm_count: int | None = None,
    ram_kib: int | None = None,
) -> tuple[str, str]:
    text = raw.rstrip(b"\x00").decode("ascii", errors="ignore").upper()
    candidates = {"E101": "ET1100_COMPATIBLE", "E252": "LAN9252_COMPATIBLE", "E253": "LAN9253_COMPATIBLE"}
    for model, family in candidates.items():
        chip_id = int(model, 16)
        # Vendor ESC identification registers are seen as either a 16-bit
        # value or a 32-bit value depending on the PDI bridge byte order.
        register_values = {
            int.from_bytes(raw, "little"),
            int.from_bytes(raw, "big"),
            int.from_bytes(raw[:2], "little") if len(raw) >= 2 else -1,
            int.from_bytes(raw[:2], "big") if len(raw) >= 2 else -1,
        }
        if model in text or chip_id in register_values:
            return model, family
    # LAN9252 exposes 3 FMMUs, 4 SyncManagers and 4 KiB DPRAM. This
    # capability signature is used only for the original Microchip part;
    # domestic compatible models remain identifiable solely by model text
    # or their explicit chip register value above.
    if (fmmu_count, sm_count, ram_kib) == (3, 4, 4):
        return "LAN9252", "LAN9252_COMPATIBLE"
    return "Generic ESC", "GENERIC"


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
    model = int.from_bytes(chip_id[:2], "little") if len(chip_id) >= 2 else None
    if esc_type and esc_type[0] == _E252_ESC_TYPE and model in _E252_CHIP_IDS:
        return "E252", "LAN9252_COMPATIBLE"
    if model == 0x9252:
        return "LAN9252", "LAN9252_COMPATIBLE"
    if model == 0x9253:
        return "LAN9253", "LAN9253_COMPATIBLE"
    return "Generic ESC", "GENERIC"


class PysoemBackend:
    """Thin pySOEM adapter. Every method must be invoked only by EtherCatWorker."""

    def __init__(self) -> None:
        self.on_trace_connect: Callable[[str], None] | None = None
        self._pysoem: Any = None
        self._master: Any = None
        self._master_open = False
        self._passive: NpcapEthercatTransport | RustBusTransport | None = None
        self._adapter_name: str | None = None
        self._connected = False
        self._mapped = False
        self._mapping_attempted = False
        self._slaves: list[SlaveInfo] = []
        self._write_fingerprints: dict[int, dict[int, bytes]] = {}
        self._cycle_count = 0
        self._wkc_errors = 0
        self._timeouts = 0
        self._consecutive = 0
        self._pdo_size_cache: dict[tuple[int, int, int], tuple[int, int]] = {}
        self._rust_latest_snapshot: ProcessDataSnapshot | None = None

    @property
    def connected(self) -> bool:
        return self._connected

    @property
    def rust_engine(self) -> bool:
        return isinstance(self._passive, RustBusTransport)

    def poll_events(self, limit: int) -> list[tuple[str, Any]]:
        return [(kind, payload) for kind, payload, _session in self.poll_events_with_session(limit)]

    def poll_events_with_session(self, limit: int) -> list[tuple[str, Any, int | None]]:
        channel = self._passive
        if not isinstance(channel, RustBusTransport):
            return []
        events = channel.poll_events_with_session(limit)
        for kind, payload, _session in events:
            if kind == "process_data":
                self._rust_latest_snapshot = payload
        return events

    def set_event_session(self, session_id: int | None) -> None:
        channel = self._passive
        if isinstance(channel, RustBusTransport):
            channel.set_event_session(session_id)

    def clear_pending_events(self) -> None:
        channel = self._passive
        if isinstance(channel, RustBusTransport):
            channel.clear_events()
        self._rust_latest_snapshot = None

    def _sync_rust_slaves(self) -> None:
        channel = self._passive
        if isinstance(channel, RustBusTransport):
            channel.set_slaves(self._slaves)

    def _load(self) -> Any:
        if self._pysoem is None:
            try:
                import pysoem
            except (ImportError, OSError) as exc:
                raise EnvironmentError(
                    "无法加载 pySOEM/Npcap。请安装 pysoem==1.1.13 和 Npcap，并启用 WinPcap API-compatible Mode。"
                ) from exc
            if pysoem.__version__ != "1.1.13":
                raise EnvironmentError(f"需要 pysoem 1.1.13，当前为 {pysoem.__version__}")
            self._pysoem = pysoem
        return self._pysoem

    def enumerate_adapters(self) -> list[AdapterInfo]:
        use_rust = self.rust_engine if self._connected else rust_bus_enabled()
        hint = "无法枚举网卡。请确认 Npcap 已安装并启用 WinPcap API-compatible Mode。"
        if use_rust:
            try:
                return RustBusTransport.list_adapters()
            except PassiveDiscoveryError as exc:
                raise EnvironmentError(hint) from exc
        pysoem = self._load()
        try:
            adapters = pysoem.find_adapters()
        except (OSError, RuntimeError) as exc:
            raise EnvironmentError(hint) from exc
        return [AdapterInfo(a.name, _decode_adapter_description(a.desc)) for a in adapters]

    def connect(self, adapter_name: str) -> None:
        if rust_bus_enabled():
            master = None
            passive = RustBusTransport(adapter_name)
        else:
            pysoem = self._load()
            master = pysoem.Master()
            master.always_release_gil = True
            passive = NpcapEthercatTransport(adapter_name)
        try:
            passive.open()
        except (ConnectionError, OSError, PassiveDiscoveryError) as exc:
            passive.close()
            hint = "请检查网卡状态、管理员权限以及 Npcap 的 WinPcap 兼容模式。"
            if ctypes.util.find_library("wpcap") is None:
                hint = "未检测到 Npcap/wpcap，请安装 Npcap 并启用 WinPcap API-compatible Mode。"
            raise EnvironmentError(f"无法打开 EtherCAT 网卡。{hint}") from exc
        self._master = master
        self._master_open = False
        self._passive = passive
        self._adapter_name = adapter_name
        self._connected = True
        self._mapped = False
        self._mapping_attempted = False
        if self.on_trace_connect is not None:
            self.on_trace_connect(adapter_name)

    def disconnect(self) -> None:
        try:
            if self._passive is not None:
                self._passive.close()
            if self._master is not None and self._master_open:
                self._master.close()
        finally:
            self._passive = None
            self._adapter_name = None
            self._master = None
            self._master_open = False
            self._connected = False
            self._mapped = False
            self._mapping_attempted = False
            self._slaves = []
            self._write_fingerprints.clear()
            self._rust_latest_snapshot = None

    def _require_master(self) -> Any:
        if not self._connected or self._master is None:
            raise CommunicationError("Master is not connected")
        return self._master

    def _require_connection(self) -> Any:
        return None if self.rust_engine else self._require_master()

    def _open_master(self) -> None:
        master = self._require_master()
        if self._master_open:
            return
        started = time.monotonic()
        logger.info("SOEM channel opening: adapter=%s", self._adapter_name)
        try:
            master.open(self._adapter_name)
        except Exception:
            logger.exception("SOEM channel open failed: adapter=%s, elapsed_ms=%.1f",
                             self._adapter_name, (time.monotonic() - started) * 1000)
            raise
        self._master_open = True
        logger.info("SOEM channel opened: adapter=%s, elapsed_ms=%.1f",
                    self._adapter_name, (time.monotonic() - started) * 1000)

    def _slave(self, position: int) -> Any:
        master = self._require_master()
        if not master.slaves:
            raise BusInitializationRequired("请先将全部从站切换到 SAFE-OP，再重试此操作。")
        if not 1 <= position <= len(master.slaves):
            raise CommunicationError(f"Slave {position} is not available")
        return master.slaves[position - 1]

    def check_write_topology(self, position: int | None) -> None:
        if isinstance(self._passive, RustBusTransport):
            self._passive.check_write_topology(position)
            return
        error = "总线拓扑已变化，请重新扫描"
        if self._passive is None or not self._write_fingerprints:
            raise TopologyChangedError(error)
        positions = tuple(self._write_fingerprints) if position is None else (position,)
        try:
            _, count = self._passive.brd(0x0000, 2, WRITE_TOPOLOGY_TIMEOUT_US)
            if count != len(self._slaves):
                raise TopologyChangedError(error)
            for target in positions:
                expected = self._write_fingerprints.get(target)
                if not expected:
                    raise TopologyChangedError(error)
                requests = [(address, len(data)) for address, data in expected.items()]
                replies = self._passive.read_many(
                    0x01, 1 - target, requests, WRITE_TOPOLOGY_TIMEOUT_US,
                )
                # Best effort: identical devices without station addresses share a
                # fingerprint, so a swap between them cannot be detected here.
                if replies != [(data, 1) for data in expected.values()]:
                    raise TopologyChangedError(error)
        except (PassiveDiscoveryError, OSError) as exc:
            raise TopologyChangedError(error) from exc

    def _config_init(
        self, *, manual_state_change: bool = False, _request: _StateRequest | None = None
    ) -> int:
        master = self._require_master()
        started = time.monotonic()
        stage = "preflight"
        count: int | None = None
        logger.info("SOEM initialization started: adapter=%s, expected_count=%d, manual=%s",
                    self._adapter_name, len(self._slaves), manual_state_change)
        try:
            positions = tuple(info.position for info in self._slaves)
            if not positions:
                raise TopologyChangedError("未发现可用于全总线初始化的从站，请先扫描总线")
            deadline = _request.deadline if _request is not None else None
            if _request is not None:
                _request.begin("initialization", EtherCatState.PRE_OP, positions)
            for position in positions:
                if _request is not None:
                    _request.position = position
                config = self._read_passive_register(position, 0x0141, 1, deadline=deadline)
                if config & 1:
                    # config_init broadcasts INIT and cannot preserve emulated states.
                    raise CommunicationError("总线含设备仿真从站，不能执行广播初始化")
                if _request is not None:
                    _request.begin("transition", EtherCatState.PRE_OP, (position,))
                    self._wait_al_control_ready(position, config, _request.deadline, _request)
            if _request is not None:
                _request.begin("initialization", EtherCatState.PRE_OP, positions)
                _request.remaining_us()
            stage = "open_channel"
            self._open_master()
            if _request is not None:
                _request.remaining_us()
            stage = "config_init"
            native_started = time.monotonic()
            previous = master.manual_state_change
            try:
                if manual_state_change:
                    master.manual_state_change = True
                with self._configuration_timeouts(_request):
                    count = int(master.config_init(False, release_gil=True))
            finally:
                master.manual_state_change = previous
            logger.info("SOEM config_init returned: adapter=%s, count=%d, expected_count=%d, elapsed_ms=%.1f",
                        self._adapter_name, count, len(self._slaves),
                        (time.monotonic() - native_started) * 1000)
            count_mismatch = count <= 0 or count != len(self._slaves) or len(master.slaves) != count
            if count_mismatch:
                master.slaves = []
                logger.warning("SOEM initialization count mismatch: adapter=%s, count=%d, expected_count=%d",
                               self._adapter_name, count, len(self._slaves))
            if _request is not None:
                _request.remaining_us()
                if count_mismatch:
                    stage = "pending_al_control"
                    # Native discovery can return early after issuing INIT. A
                    # pending PDI request still needs its original deadline.
                    for position in positions:
                        raw, code = self._read_al(position, _request)
                        pending = self._read_passive_register(position, 0x0220, 2, deadline=_request.deadline) & 1
                        logger.warning("SOEM initialization incomplete: slave=%d, raw_state=0x%04X, "
                                       "al_code=0x%04X, al_control_pending=%d",
                                       position, raw, code, pending)
                        if not raw & 0x10:
                            self._wait_al_control_ready(
                                position, self._read_passive_register(position, 0x0141, 1, deadline=_request.deadline),
                                _request.deadline, _request,
                            )
            if count_mismatch or any(
                info.identity_valid and (int(slave.man), int(slave.id), int(slave.rev)) != (
                    info.identity.vendor_id, info.identity.product_code, info.identity.revision,
                )
                for info, slave in zip(self._slaves, master.slaves)
            ):
                raise TopologyChangedError("总线拓扑已变化，请重新扫描")
            # PySOEM's bundled SOEM assigns station addresses at EC_NODEOFFSET + position.
            for position, fingerprint in self._write_fingerprints.items():
                fingerprint[0x0010] = (0x1000 + position).to_bytes(2, "little")
            logger.info("SOEM initialization finished: adapter=%s, count=%d, expected_count=%d, elapsed_ms=%.1f",
                        self._adapter_name, count, len(self._slaves), (time.monotonic() - started) * 1000)
            return count
        except Exception:
            master.slaves = []
            self._mapped = False
            logger.exception("SOEM initialization failed: adapter=%s, stage=%s, count=%s, "
                             "expected_count=%d, elapsed_ms=%.1f",
                             self._adapter_name, stage, count, len(self._slaves),
                             (time.monotonic() - started) * 1000)
            raise

    def _ensure_operational(
        self, *, manual_state_change: bool = False, _request: _StateRequest | None = None,
    ) -> Any:
        master = self._require_master()
        if master.slaves:
            return master
        try:
            self._config_init(manual_state_change=manual_state_change, _request=_request)
        except (StateTransitionTimeoutError, StateRegisterReadError, TopologyChangedError):
            raise
        except Exception as exc:
            raise CommunicationError(f"初始化从站运行通道失败：{exc}") from exc
        self._mapping_attempted = False
        self._mapped = False
        return master

    @contextmanager
    def _configuration_timeouts(self, request: _StateRequest | None):
        if request is None or self._pysoem is None:
            yield
            return
        # Native configuration is synchronous. Bound its individual waits and
        # check the shared deadline when it returns; never abandon a running call.
        remaining = request.remaining_us()
        timeouts = self._pysoem.settings.timeouts
        original = {name: getattr(timeouts, name) for name in (
            "ret", "safe", "eeprom", "tx_mailbox", "rx_mailbox", "state",
        )}
        try:
            for name, value in original.items():
                setattr(timeouts, name, min(value, remaining))
            yield
        finally:
            for name, value in original.items():
                setattr(timeouts, name, value)

    def _serial(self, slave: Any) -> int:
        try:
            # Serial is the 32-bit SII identity field beginning at word 0x0E.
            # Do not probe optional CoE 0x1018 during discovery: devices without
            # mailbox support otherwise consume the full SDO timeout per slave.
            return int.from_bytes(slave.eeprom_read(0x0E), "little")
        except Exception:
            return 0

    def _sii_discovery_info(
        self, slave: Any, position: int | None = None
    ) -> tuple[int | None, int | None, str | None, str | None]:
        """Read the bounded SII summary needed during discovery."""
        deadline = time.monotonic() + 0.1
        cached_capacity_words: int | None = None
        cached_categories = b""
        if position is not None:
            try:
                size_data = self.eeprom_read_block(position, 0x3E, 4).data
                cached_capacity_words = (int.from_bytes(size_data[:2], "little") + 1) * 64
                category_words = min(max(cached_capacity_words - 0x40, 0), 256)
                if category_words:
                    cached_categories = self.eeprom_read_block(
                        position, 0x40, category_words * 2
                    ).data
            except Exception:
                return None, None, None, None

        def read(word: int) -> bytes:
            if cached_capacity_words is not None:
                if word == 0x3E:
                    return (cached_capacity_words // 64 - 1).to_bytes(2, "little") + b"\x01\x00"
                offset = (word - 0x40) * 2
                value = cached_categories[offset:offset + 4]
                if len(value) != 4:
                    raise ValueError("SII discovery summary exceeds bounded prefix")
                return value
            if time.monotonic() >= deadline:
                raise TimeoutError("SII discovery deadline exceeded")
            value = slave.eeprom_read(word, timeout=DISCOVERY_FPRD_TIMEOUT_US)
            if len(value) != 4:
                raise ValueError("Truncated SII word read")
            return value

        def payload(start: int, words: int) -> bytes:
            chunks = [read(start + offset) for offset in range(0, words, 2)]
            return b"".join(chunks)[: words * 2]

        strings: tuple[str, ...] = ()
        general = b""
        input_size: int | None = None
        output_size: int | None = None
        try:
            capacity_words = (int.from_bytes(read(0x3E)[:2], "little") + 1) * 64
            word = 0x40
            for _ in range(128):
                if word + 2 > min(capacity_words, 0x10000):
                    break
                header = read(word)
                kind = int.from_bytes(header[:2], "little")
                length = int.from_bytes(header[2:], "little")
                if kind == 0xFFFF or word + 2 + length > min(capacity_words, 0x10000):
                    break
                if kind == 0x000A:
                    strings = SiiParser._parse_strings(payload(word + 2, length))
                elif kind == 0x001E:
                    general = payload(word + 2, length)
                elif kind == 0x0029:
                    if length % 4 or length > 16 * 4:
                        break
                    sizes: dict[int, int | None] = {3: 0, 4: 0}
                    for offset in range(word + 2, word + 2 + length, 4):
                        sm = read(offset) + read(offset + 2)
                        if sm[7] in sizes and sm[6] & 1:
                            size = int.from_bytes(sm[2:4], "little")
                            previous = sizes[sm[7]]
                            # An enabled SM with no default length needs online mapping.
                            sizes[sm[7]] = (
                                previous + size if size and previous is not None else None
                            )
                    input_size, output_size = sizes[4], sizes[3]
                    break
                word += 2 + length

        except Exception:
            pass

        def string(index: int) -> str | None:
            return strings[index - 1] if 0 < index <= len(strings) else None

        product_type = string(general[0]) if len(general) >= 1 else None
        product_model = None
        if len(general) >= 4:
            product_model = string(general[2]) or string(general[3])
        return input_size, output_size, product_type, product_model

    def _sii_pdo_sizes(self, slave: Any) -> tuple[int | None, int | None]:
        input_size, output_size, _, _ = self._sii_discovery_info(slave)
        return input_size, output_size

    def _basic_info(self, position: int, slave: Any) -> SlaveInfo:
        try:
            state = EtherCatState(int(slave.state) & 0x0F)
        except ValueError:
            state = EtherCatState.NONE
        key = (int(slave.man), int(slave.id), int(slave.rev))
        input_size, output_size = self._pdo_size_cache.get(key, (None, None))
        return SlaveInfo(
            position,
            slave.name,
            SlaveIdentity(slave.man, slave.id, slave.rev, 0),
            state,
            int(slave.al_status),
            input_size,
            output_size,
            raw_state=int(slave.state),
            pdo_size_source="cache" if input_size is not None else "unknown",
        )

    def _info(self, position: int, slave: Any) -> SlaveInfo:
        basic = self._basic_info(position, slave)
        configured_address = None
        pdi_type = None
        chip_model, family = "Generic ESC", "GENERIC"
        try:
            configured_address = int.from_bytes(
                slave._fprd(0x0010, 2, DISCOVERY_FPRD_TIMEOUT_US), "little"
            )
        except Exception:
            pass
        try:
            pdi_type = slave._fprd(0x0140, 1, DISCOVERY_FPRD_TIMEOUT_US)[0]
        except Exception:
            pass
        esc_type = b""
        try:
            esc_type = slave._fprd(0x0000, 1, DISCOVERY_FPRD_TIMEOUT_US)
        except Exception:
            pass
        chip_id = b""
        try:
            if not (esc_type and esc_type[0] == 0x11):
                chip_id = slave._fprd(0x0E02, 2, DISCOVERY_FPRD_TIMEOUT_US)
        except Exception:
            pass
        chip_model, family = _chip_from_identification_registers(esc_type, chip_id)
        chip_raw = b""
        if chip_model == "Generic ESC":
            try:
                chip_raw = slave._fprd(0x0E00, 4, DISCOVERY_FPRD_TIMEOUT_US)
            except Exception:
                # Some ESCs reject reads in the 0x0E00 area; the capability
                # signature below still identifies original vendor chips.
                pass
        try:
            capabilities = slave._fprd(0x0004, 3, DISCOVERY_FPRD_TIMEOUT_US)
        except Exception:
            capabilities = None
        if chip_model == "Generic ESC" and (capabilities is not None or chip_raw):
            chip_model, family = _chip_from_register(
                chip_raw,
                fmmu_count=capabilities[0] if capabilities is not None else None,
                sm_count=capabilities[1] if capabilities is not None else None,
                ram_kib=capabilities[2] if capabilities is not None else None,
            )
        return replace(
            basic,
            configured_address=configured_address,
            chip_model=chip_model,
            register_family=family,
            pdi_type=pdi_type,
        )

    def _read_eeprom_status(
        self, slave: Any, timeout_us: int = DISCOVERY_FPRD_TIMEOUT_US
    ) -> int:
        data = slave._fprd(0x0502, 2, timeout_us)
        if len(data) != 2:
            raise CommunicationError("EEPROM 状态寄存器读取不完整")
        return int.from_bytes(data, "little")

    def _eeprom_status_info(self, info: SlaveInfo, slave: Any) -> SlaveInfo:
        try:
            return replace(info, eeprom_status=self._read_eeprom_status(slave), eeprom_status_error=None)
        except Exception as exc:
            return replace(info, eeprom_status=None, eeprom_status_error=str(exc))

    def _read_eeprom_prefix(self, slave: Any, status: int) -> bytes:
        """Read only words 0..7 without SOEM's cached EEPROM ownership.

        pySOEM 1.1.13 eeprom_read() discards the low-level read result status.
        Use checked FPRD/FPWR here and restore ECAT/PDI ownership in finally.
        No EEPROM Write or Reload command is issued.
        """
        if status & 0x8000:
            raise CommunicationError("EEPROM 接口忙，未读取配置区")
        ownership = slave._fprd(0x0500, 2, DISCOVERY_FPRD_TIMEOUT_US)
        if len(ownership) != 2:
            raise CommunicationError("EEPROM 控制权读取不完整")
        restore = ownership[0] & 3
        if ownership[1] & 1:
            restore = (restore | 1) & ~2  # Offer control back to the PDI owner.
        size = 8 if status & 0x40 else 4
        result = bytearray()

        def wait_idle() -> int:
            deadline = time.monotonic() + 0.02
            while True:
                current = self._read_eeprom_status(slave)
                if not current & 0x8000:
                    return current
                if time.monotonic() >= deadline:
                    raise CommunicationError("EEPROM 读取超时")

        try:
            # Force ECAT access, then release the force bit (SOEM sequence).
            slave._fpwr(0x0500, b"\x02", DISCOVERY_FPRD_TIMEOUT_US)
            slave._fpwr(0x0500, b"\x00", DISCOVERY_FPRD_TIMEOUT_US)
            access = slave._fprd(0x0500, 2, DISCOVERY_FPRD_TIMEOUT_US)
            if len(access) != 2 or access[0] & 1 or access[1] & 1:
                raise CommunicationError("未取得 EEPROM 读取控制权")
            if wait_idle() & 0x6000:
                slave._fpwr(0x0502, b"\x00\x00", DISCOVERY_FPRD_TIMEOUT_US)
                if self._read_eeprom_status(slave) & 0x6000:
                    raise CommunicationError("EEPROM 命令错误未清除")
            for offset in range(0, 16, size):
                slave._fpwr(0x0504, (offset // 2).to_bytes(4, "little"), DISCOVERY_FPRD_TIMEOUT_US)
                slave._fpwr(0x0502, b"\x00\x01", DISCOVERY_FPRD_TIMEOUT_US)
                current = wait_idle()
                if current & 0x6000:
                    raise CommunicationError(f"EEPROM 读取失败，状态 0x{current:04X}")
                chunk = slave._fprd(0x0508, size, DISCOVERY_FPRD_TIMEOUT_US)
                if len(chunk) != size:
                    raise CommunicationError("EEPROM 配置区读取不完整")
                result.extend(chunk)
        finally:
            try:
                slave._fpwr(0x0500, bytes([restore]), DISCOVERY_FPRD_TIMEOUT_US)
                actual = slave._fprd(0x0500, 1, DISCOVERY_FPRD_TIMEOUT_US)
                if len(actual) != 1 or actual[0] & 3 != restore:
                    raise CommunicationError("EEPROM 控制权归还复核失败")
            except Exception as exc:
                raise CommunicationError(f"EEPROM 控制权归还失败：{exc}") from exc
        return bytes(result)

    def scan(
        self, on_discovered: Callable[[list[SlaveInfo]], None] | None = None
    ) -> list[SlaveInfo]:
        master = self._require_connection()
        started = time.monotonic()
        stage = "prepare_channels"
        logger.info("Passive scan started: adapter=%s, soem_open=%s", self._adapter_name, self._master_open)
        try:
            if self._passive is None or self._adapter_name is None:
                raise CommunicationError("被动发现通道不可用，请重新连接网卡")
            self._mapped = False
            self._mapping_attempted = False
            self._slaves = []
            self._write_fingerprints.clear()
            self._rust_latest_snapshot = None
            self._sync_rust_slaves()
            if self._master_open:
                master.close()
                self._master_open = False
                logger.info("SOEM channel closed before passive scan: adapter=%s", self._adapter_name)
            if master is not None:
                master.slaves = []
            stage = "discovery"
            rust_channel = self._passive if isinstance(self._passive, RustBusTransport) else None
            if rust_channel is not None:
                rust_channel.invalidate_topology()
            try:
                discovered = passive_discover(self._adapter_name, transport=self._passive)
            except PassiveMediaDisconnected:
                logger.info("Passive scan link disconnected: adapter=%s", self._adapter_name)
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
            if rust_channel is not None and fingerprints:
                stage = "build_topology"
                rust_channel.build_topology(list(fingerprints.values()))
            elif rust_channel is None:
                self._write_fingerprints = fingerprints
            self._slaves = slaves
            self._sync_rust_slaves()
            for item in discovered:
                logger.info("Passive scan slave: position=%d, raw_state=0x%04X, al_code=0x%04X, "
                            "configured_address=%s, sii_status=%s, scan_errors=%s, sii_error=%s",
                            item.position, item.state, item.al_status, item.configured_address,
                            item.sii_status, item.scan_errors, item.sii_error)
            stage = "notify_discovered"
            if on_discovered is not None:
                on_discovered(list(self._slaves))
            logger.info("Passive scan finished: adapter=%s, count=%d, elapsed_ms=%.1f, soem_open=%s",
                        self._adapter_name, len(self._slaves), (time.monotonic() - started) * 1000,
                        self._master_open)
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
        )
        read_errors = [error for error in item.scan_errors if "0x0130" in error or "0x0134" in error]
        raw = None if any("0x0130" in error for error in read_errors) else item.state
        code = None if any("0x0134" in error for error in read_errors) else item.al_status
        if read_errors or state is EtherCatState.NONE:
            info = replace(info, state_error="尚未取得有效状态读数")
        return _state_observation(info, raw, code, CommunicationError("；".join(read_errors)) if read_errors else None)

    def read_states(self, refresh_eeprom: bool = False, *, _request: _StateRequest | None = None) -> list[SlaveInfo]:
        master = self._require_connection()
        deadline = _request.deadline if _request is not None else None
        if not self._slaves:
            return []
        if self._passive is not None and self._slaves:
            try:
                states: list[SlaveInfo] = []
                for info in self._slaves:
                    raw_state = al_code = None
                    read_error = None
                    for attempt in range(3):
                        raw_state = al_code = None
                        try:
                            raw, raw_wkc = self._passive.aprd(info.position, 0x0130, 2, _remaining_timeout_us(deadline))
                            raw_state = int.from_bytes(raw, "little") if raw_wkc == 1 and len(raw) == 2 else None
                            code, code_wkc = self._passive.aprd(info.position, 0x0134, 2, _remaining_timeout_us(deadline))
                            al_code = int.from_bytes(code, "little") if code_wkc == 1 and len(code) == 2 else None
                            if raw_wkc != 1 or code_wkc != 1 or len(raw) != 2 or len(code) != 2:
                                error_type = PassiveNoResponse if raw_wkc == 0 or code_wkc == 0 else StateRegisterReadError
                                raise error_type(f"状态读取响应无效：AL Status WKC={raw_wkc}, 长度={len(raw)}/2；"
                                                 f"AL Code WKC={code_wkc}, 长度={len(code)}/2")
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
                    states.append(_state_observation(info, raw_state, al_code, read_error))
                self._slaves = [self._sm_info(info, deadline=deadline) for info in states]
                if refresh_eeprom:
                    refreshed = []
                    for info in self._slaves:
                        try:
                            status = self._read_passive_register(info.position, 0x0502, 2, traversal=True)
                        except CommunicationError as exc:
                            refreshed.append(replace(info, eeprom_status=None, eeprom_status_error=str(exc)))
                        else:
                            refreshed.append(replace(info, eeprom_status=status, eeprom_status_error=None))
                    self._slaves = refreshed
                self._sync_rust_slaves()
                if any(info.state_error for info in self._slaves):
                    raise StateReadFailure(list(self._slaves))
                return list(self._slaves)
            except (StateReadFailure, StateTransitionTimeoutError):
                raise
            except Exception as exc:
                raise CommunicationError(f"读取从站状态失败：{exc}") from exc
        if not master.slaves:
            raise CommunicationError("无法读取从站状态：原始通道不可用，且尚未初始化全总线")
        master.read_state()
        if len(self._slaves) != len(master.slaves):
            self._slaves = [self._info(i, slave) for i, slave in enumerate(master.slaves, 1)]
        else:
            refreshed: list[SlaveInfo] = []
            for cached, slave in zip(self._slaves, master.slaves, strict=True):
                refreshed.append(_state_observation(cached, int(slave.state), int(slave.al_status)))
            self._slaves = refreshed
        if refresh_eeprom:
            self._slaves = [
                self._eeprom_status_info(info, slave)
                for info, slave in zip(self._slaves, master.slaves, strict=True)
            ]
        self._sync_rust_slaves()
        return list(self._slaves)

    def probe_states(self) -> list[SlaveInfo]:
        self._require_connection()
        if self._passive is None:
            raise CommunicationError("被动状态探测通道不可用")
        states = []
        for info in self._slaves:
            raw = code = None
            try:
                # One read-only frame per slave; never initialize SOEM or retry a probe.
                values = self._passive.read_many(
                    0x01, 1 - info.position, [(0x0130, 2), (0x0134, 2)], 2000
                )
                if len(values) != 2:
                    raise StateRegisterReadError("状态探测返回的寄存器数量异常")
                raw = int.from_bytes(values[0][0], "little") if values[0][1] == 1 and len(values[0][0]) == 2 else None
                code = int.from_bytes(values[1][0], "little") if values[1][1] == 1 and len(values[1][0]) == 2 else None
                if any(wkc != 1 or len(data) != 2 for data, wkc in values):
                    error_type = PassiveNoResponse if any(wkc == 0 for _, wkc in values) else StateRegisterReadError
                    raise error_type(f"状态探测响应无效：WKC={[wkc for _, wkc in values]}，"
                                     f"长度={[len(data) for data, _ in values]}")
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
            raise CommunicationError("被动状态控制通道不可用")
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
                    f"从站 {position} AL Control 等待 PDI 处理超时；"
                    f"AL status 0x{raw:04X}, AL status code 0x{code:04X}"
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
                f"从站 {position} 请求 {expected.label} 失败："
                f"AL status 0x{raw:04X}, AL status code 0x{code:04X}, "
                f"ESC configuration 0x{esc_config:02X} (device emulation {esc_config & 1})"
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
        self, position: int, state: EtherCatState, deadline: float, request: _StateRequest | None,
    ) -> None:
        self.request_state(
            position, state, _remaining_timeout_us(deadline), process_data=False,
            _request=request, _rust_flow=True,
        )

    def _rust_request_state(
        self,
        position: int | None,
        state: EtherCatState,
        timeout_us: int,
        *,
        process_data: bool,
        mapped_only: bool,
        cycle_period_ms: int,
        _request: _StateRequest | None,
    ) -> list[SlaveInfo]:
        if _request is None:
            request = _StateRequest(timeout_us, time.monotonic() + timeout_us / 1_000_000, state)
            try:
                return self._rust_request_state(
                    position, state, timeout_us, process_data=process_data, mapped_only=mapped_only,
                    cycle_period_ms=cycle_period_ms, _request=request,
                )
            except (BusInitializationRequired, RustStationAddressError, RustNotSent):
                raise
            except Exception as exc:
                raise StateRequestFailure(request, exc) from exc
        channel = self._passive
        if not isinstance(channel, RustBusTransport):
            raise CommunicationError("当前 Rust 会话无法请求该状态，请确认总线已扫描")
        if not self._slaves:
            raise CommunicationError("未发现可用于状态请求的从站")
        if cycle_period_ms not in {4, 10, 20, 50}:
            raise ValueError("cycle_period_ms must be one of 4, 10, 20, or 50")
        deadline = _request.deadline
        positions = tuple(range(1, len(self._slaves) + 1)) if position is None else (position,)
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
                self._rust_python_state(target_position, state, deadline, _request)
                continue
            if state in (EtherCatState.SAFE_OP, EtherCatState.OP) and current is EtherCatState.INIT:
                self._rust_python_state(target_position, EtherCatState.PRE_OP, deadline, _request)
            _request.begin("transition", state, (target_position,))
            _request.position = target_position
            remaining_us = _remaining_timeout_us(deadline)
            try:
                result = channel.request_state(
                    target_position, int(state), cycle_period_ms, remaining_us,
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
        process_data: bool = True,
        mapped_only: bool = False,
        cycle_period_ms: int = 10,
        _request: _StateRequest | None = None,
        _rust_flow: bool = False,
    ) -> list[SlaveInfo]:
        if not process_data and _request is None:
            request = _StateRequest(timeout_us, time.monotonic() + timeout_us / 1_000_000, state)
            try:
                return self.request_state(
                    position, state, timeout_us, process_data=False, cycle_period_ms=cycle_period_ms,
                    _request=request, _rust_flow=_rust_flow,
                )
            except (BusInitializationRequired, RustStationAddressError, RustNotSent):
                raise
            except Exception as exc:
                raise StateRequestFailure(request, exc) from exc
        if self.rust_engine and not _rust_flow:
            return self._rust_request_state(
                position, state, timeout_us, process_data=process_data, mapped_only=mapped_only,
                cycle_period_ms=cycle_period_ms, _request=_request,
            )
        master = None if self.rust_engine else self._require_master()
        if mapped_only and not self.pdo_mapped:
            raise BusInitializationRequired("请先将全部从站切换到 SAFE-OP")
        deadline = _request.deadline if _request is not None else time.monotonic() + timeout_us / 1_000_000
        if _request is not None and (self._passive is None or not self._slaves):
            raise CommunicationError("未发现可用于状态请求的从站")
        rebuild_safe_op = position is None and state is EtherCatState.SAFE_OP and not self.pdo_mapped
        configurations: dict[int, int] = {}
        rust_preop = self.rust_engine and state is EtherCatState.PRE_OP
        if self._passive is not None and self._slaves:
            positions = range(1, len(self._slaves) + 1) if position is None else (position,)
            positions = tuple(positions)
            if _request is not None:
                _request.begin("read", state, positions)
            for target_position in positions:
                if not 1 <= target_position <= len(self._slaves):
                    raise CommunicationError(f"从站 {target_position} 不可用")
                if _request is not None:
                    self._read_al(target_position, _request)
                configurations[target_position] = self._read_passive_register(target_position, 0x0141, 1, deadline=deadline)
            configure_mailbox: set[int] = set()
            if rust_preop:
                for index in positions:
                    if configurations[index] & 1:
                        continue
                    raw = (
                        _request.observed[index][0] if _request is not None
                        else self._read_passive_register(index, 0x0130, 2, deadline=deadline)
                    )
                    if (raw & 0x0F) == int(EtherCatState.INIT) and not self._mailbox_ready(index, deadline):
                        configure_mailbox.add(index)
            if _request is not None:
                if not rebuild_safe_op and not configure_mailbox and all(
                    al_state_reached(_request.observed[index][0], state) for index in positions
                ):
                    return self._state_request_result(state, _request)
                for index in positions:
                    step = EtherCatState.PRE_OP if state is EtherCatState.SAFE_OP and (
                        _request.observed[index][0] & 0x0F
                    ) == int(EtherCatState.INIT) else state
                    _request.begin("transition", step, (index,))
                    self._wait_al_control_ready(
                        index, configurations[index], _request.deadline, _request, expected=state,
                    )
                    _request.remaining_us()
                if not rebuild_safe_op and not configure_mailbox and all(
                    al_state_reached(_request.observed[index][0], state) for index in positions
                ):
                    return self._state_request_result(state, _request)
            emulated = all(config & 1 for config in configurations.values())
            direct_preop = rust_preop or (
                not process_data and state is EtherCatState.PRE_OP
                and all(
                    config & 1 or self._mailbox_ready(index, deadline)
                    for index, config in configurations.items()
                )
            )
            direct = rust_preop or (
                emulated and (not process_data or state in (EtherCatState.INIT, EtherCatState.PRE_OP))
            ) or (not process_data and (
                state in (EtherCatState.INIT, EtherCatState.OP) or direct_preop
                or state is EtherCatState.SAFE_OP and all(
                    (_request.observed[index][0] & 0x0F) in (4, 8) for index in positions
                )
            ))
            if direct and not rebuild_safe_op:
                if state in (EtherCatState.INIT, EtherCatState.PRE_OP):
                    self._invalidate_mapping()
                for target_position in positions:
                    config = configurations[target_position]
                    if target_position not in configure_mailbox and _request is not None and al_state_reached(
                        _request.observed[target_position][0], state
                    ):
                        continue
                    if (config & 1) == 0 and state in (EtherCatState.INIT, EtherCatState.PRE_OP):
                        raw = self._read_passive_register(target_position, 0x0130, 2, deadline=deadline)
                        if raw & 0x10:
                            self._write_al_control(
                                target_position, (raw & 0x0F) | 0x10,
                                EtherCatState(raw & 0x0F), deadline, config, _request=_request,
                            )
                    if target_position in configure_mailbox:
                        if _request is not None:
                            _request.begin("initialization", state, (target_position,))
                        self._configure_passive_mailbox(target_position, deadline)
                    self._write_al_control(
                        target_position, int(state), state, deadline, config, _request=_request,
                        always_write=target_position in configure_mailbox,
                    )
                return self._state_request_result(state, _request)
        if self.rust_engine:
            raise CommunicationError("当前 Rust 会话无法请求该状态，请确认总线已扫描")
        # Single-slave states need the bus configured by a full SAFE-OP request first.
        initialization_required = "请先将全部从站切换到 SAFE-OP"
        if position is not None and not master.slaves:
            raise BusInitializationRequired(initialization_required)
        if position is None:
            if rebuild_safe_op and master.slaves:
                self._config_init(manual_state_change=True, _request=_request)
                self._mapping_attempted = False
            target = self._ensure_operational(manual_state_change=True, _request=_request)
        else:
            target = self._slave(position)
        if _request is None:
            master.read_state()
        in_init = (
            any((raw & 0x0F) == 1 for raw, _code in _request.observed.values())
            if _request is not None else any((int(s.state) & 0x0F) in (0, 1) for s in master.slaves)
        )
        if in_init:
            self._invalidate_mapping()
        needs_mapping = not self._mapped and (
            state is EtherCatState.SAFE_OP or process_data and state is EtherCatState.OP
        )
        if (mapped_only or position is not None) and needs_mapping:
            raise BusInitializationRequired(initialization_required)
        # Direct OP is an AL-control operation; do not turn its ErrorInd bit into
        # a PREOP acknowledgement cycle before writing the requested state.
        if process_data or state is not EtherCatState.OP:
            for index, slave in enumerate(master.slaves, 1):
                if (position is None or index == position) and not (configurations.get(index, 0) & 1):
                    if _request is not None:
                        raw, _code = self._read_al(index, _request)
                        if raw & 0x10:
                            self._write_al_control(
                                index, (raw & 0x0F) | 0x10, EtherCatState(raw & 0x0F),
                                deadline, configurations[index], _request=_request,
                            )
                    else:
                        self._acknowledge_error(slave, state, timeout_us)

        if state in (EtherCatState.INIT, EtherCatState.PRE_OP):
            self._invalidate_mapping()
        if needs_mapping:
            self.map_process_data(_request=_request)
        if _request is not None and self._passive is not None:
            for index in positions:
                raw, _code = self._read_al(index, _request)
                if al_state_reached(raw, state):
                    continue
                self._write_al_control(
                    index, int(state), state, deadline, configurations[index], _request=_request,
                )
            return self._state_request_result(state, _request)
        if state is EtherCatState.OP and process_data:
            selected = list(enumerate(master.slaves, 1)) if position is None else [(position, target)]
            if all(al_state_reached(int(slave.state), state) for _, slave in selected):
                return self.read_states()
            if any(not any(al_state_reached(int(slave.state), ready) for ready in (EtherCatState.SAFE_OP, state))
                   for _, slave in selected):
                self._transition(target, EtherCatState.SAFE_OP, timeout_us)
            try:
                self._transition(target, state, timeout_us)
            except (StateTransitionTimeoutError, AlControlWriteError) as exc:
                request = _StateRequest(timeout_us, deadline, state)
                request.observed = {index: (int(slave.state), int(slave.al_status)) for index, slave in selected}
                unmet = tuple(index for index, (raw, _) in request.observed.items() if not al_state_reached(raw, state))
                request.begin("transition", state, unmet)
                raise StateRequestFailure(request, exc) from exc
            return self.read_states()
        self._transition(target, state, timeout_us, process_data=process_data)
        return self.read_states()

    def _state_request_result(self, state: EtherCatState, request: _StateRequest | None) -> list[SlaveInfo]:
        if request is not None:
            request.begin("refresh", state, tuple(request.observed))
            return self.read_states(_request=request)
        return self.read_states()

    def clear_error(self, position: int, timeout_us: int) -> list[SlaveInfo]:
        if self.rust_engine:
            if self._passive is None or not self._slaves:
                raise CommunicationError(f"从站 {position} 的原始通道不可用，请先扫描总线")
        else:
            self._require_master()
        if self._passive is not None and self._slaves:
            if not 1 <= position <= len(self._slaves):
                raise CommunicationError(f"从站 {position} 不可用")
            deadline = time.monotonic() + timeout_us / 1_000_000
            esc_config = self._read_passive_register(position, 0x0141, 1, deadline=deadline)
            raw = self._read_passive_register(position, 0x0130, 2, deadline=deadline)
            if raw & 0x10:
                try:
                    state = EtherCatState(raw & 0x0F)
                except ValueError as exc:
                    raise CommunicationError(f"从站 {position} AL status 0x{raw:04X} 无法确认") from exc
                control = int(state) if esc_config & 1 else int(state) | 0x10
                self._write_al_control(position, control, state, deadline, esc_config)
            return self.read_states()
        master = self._require_master()
        slave = self._slave(position)
        master.read_state()
        if int(slave.state) & 0x10:
            self._acknowledge_error(slave, EtherCatState(int(slave.state) & 0x0F), timeout_us)
        return self.read_states()

    def _acknowledge_error(self, slave: Any, state: EtherCatState, timeout_us: int) -> None:
        raw = int(slave.state)
        if raw & 0x10:
            logger.warning(
                "Acknowledging %s: AL state 0x%02X, code 0x%04X",
                slave.name, raw, int(slave.al_status),
            )
            original_error = self._state_transition_error(slave, state, raw, timeout_us)
            slave.state = (raw & 0x0F) | 0x10
            wkc = slave.write_state()
            if wkc is not None and wkc <= 0:
                raise AlControlWriteError(f"AL Control 错误确认写入失败，WKC={wkc}：{original_error}")
            deadline = time.monotonic() + timeout_us / 1_000_000
            while True:
                actual = self._check_state(slave, raw & 0x0F, min(1000, timeout_us))
                if al_state_reached(actual, raw & 0x0F) or (actual & 0x0F) != (raw & 0x0F):
                    break
                if time.monotonic() >= deadline:
                    break
                time.sleep(0.001)
            if not al_state_reached(actual, raw & 0x0F):
                raise CommunicationError(f"Error acknowledgement failed: {original_error}")

    def _transition(
        self, target: Any, state: EtherCatState, timeout_us: int, *, process_data: bool = True
    ) -> None:
        target.state = int(state)
        wkc = target.write_state()
        if wkc is not None and wkc <= 0:
            raise AlControlWriteError(f"请求 {state.label} 时 AL Control 写入失败，WKC={wkc}")
        if state is EtherCatState.OP and process_data:
            deadline = time.monotonic() + timeout_us / 1_000_000
            while True:
                snapshot = self.exchange_process_data(min(2000, timeout_us))
                actual = self._check_state(target, int(state), min(1000, timeout_us))
                if actual & 0x10:
                    break
                if al_state_reached(actual, state) and snapshot.actual_wkc == snapshot.expected_wkc:
                    return
                if time.monotonic() >= deadline:
                    if al_state_reached(actual, state):
                        raise CommunicationError(
                            f"OP process data WKC {snapshot.actual_wkc}, expected {snapshot.expected_wkc}"
                        )
                    break
        else:
            deadline = time.monotonic() + timeout_us / 1_000_000
            actual = self._check_state(target, int(state), timeout_us)
        if not al_state_reached(actual, state):
            timed_out = time.monotonic() >= deadline
            error = self._state_transition_error(target, state, actual, timeout_us)
            # Keep the original transition failure if a follow-up state read
            # is unavailable. Diagnostics must never replace the root error.
            try:
                self.read_states()
            except Exception:
                pass
            if timed_out:
                raise StateTransitionTimeoutError(str(error)) from error
            raise error

    def _check_state(self, target: Any, expected: int, timeout_us: int) -> int:
        # SOEM returns only the low state nibble. The refreshed .state retains
        # ErrorInd; a broadcast check additionally needs individual slave reads.
        target.state_check(expected, timeout_us)
        if target is self._master:
            target.read_state()
            if not target.slaves:
                return 0
            return next((int(s.state) for s in target.slaves if not al_state_reached(int(s.state), expected)), expected)
        return int(target.state)

    def _state_transition_error(
        self, target: Any, requested: EtherCatState, actual: int, timeout_us: int
    ) -> CommunicationError:
        master = self._master
        if master is not None and target is master:
            candidates = list(getattr(master, "slaves", ()))
        else:
            candidates = [target]

        diagnostics: list[str] = []
        for index, slave in enumerate(candidates, 1):
            al_status = int(getattr(slave, "state", actual)) & 0xFFFF
            al_code = int(getattr(slave, "al_status", 0)) & 0xFFFF
            try:
                live_code = int.from_bytes(slave._fprd(0x0134, 2, min(timeout_us, 2000)), "little")
                al_code = live_code or (al_code if al_status & 0x10 else 0)
            except Exception:
                pass
            name = str(getattr(slave, "name", "")).strip() or f"slave {index}"
            detail = f"{name} AL status 0x{al_status:04X}"
            detail += f", AL status code 0x{al_code:04X}"
            detail += f" ({al_status_info(al_code).name})"
            if self._passive is not None and master is not None:
                position = next((number for number, item in enumerate(master.slaves, 1) if item is slave), index)
                try:
                    esc_config = self._read_passive_register(position, 0x0141, 1)
                    detail += f", ESC configuration 0x{esc_config:02X} (device emulation {esc_config & 1})"
                except CommunicationError:
                    pass
            diagnostics.append(detail)

        details = "; ".join(diagnostics) or "AL status unavailable"
        return CommunicationError(
            f"State transition to {requested.label} failed (actual 0x{actual:02X}; {details})"
        )

    def reconfig(self, position: int, timeout_us: int) -> bool:
        return self.reconfig_with_result(position, timeout_us).succeeded

    def reconfig_with_result(self, position: int, timeout_us: int) -> ReconfigResult:
        master = None if self.rust_engine else self._require_master()
        if master is not None and master.slaves:
            slave = self._slave(position)
            self._invalidate_mapping()
            raw = int(slave.reconfig(timeout_us))
            return ReconfigResult(al_state_reached(raw, EtherCatState.SAFE_OP), EtherCatState.SAFE_OP)

        if not any(info.position == position for info in self._slaves) or self._passive is None:
            raise CommunicationError(f"从站 {position} 的原始重配置通道不可用，请先扫描总线")
        deadline = time.monotonic() + timeout_us / 1_000_000
        config = self._read_passive_register(position, 0x0141, 1, deadline=deadline)
        raw, _ = self._read_al(position, deadline=deadline)
        original = EtherCatState(raw & 0x0F)
        target = min(original, EtherCatState.PRE_OP)
        notice = None
        restore_safe_op = self.rust_engine and original in (EtherCatState.SAFE_OP, EtherCatState.OP)
        if restore_safe_op:
            target = EtherCatState.SAFE_OP
        elif original in (EtherCatState.SAFE_OP, EtherCatState.OP):
            notice = f"从站原为 {original.label}，恢复该状态需要全总线 PDO 映射，已停在 PRE-OP"
        elif original is EtherCatState.BOOT:
            notice = "从站原为 BOOT，本次重配置使用标准邮箱，已停在 PRE-OP"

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

    def recover(self, position: int, timeout_us: int) -> bool:
        if self.rust_engine:
            if not any(info.position == position for info in self._slaves) or self._passive is None:
                raise CommunicationError(f"从站 {position} 的原始重配置通道不可用，请先扫描总线")
            self._invalidate_mapping()
            channel = self._passive
            assert isinstance(channel, RustBusTransport)
            try:
                channel.check_write_topology(position)
            except (RustStationAddressError, TopologyChangedError):
                return False
            except RustNotSent:
                raise
            except PassiveDiscoveryError as exc:
                raise self._normalize_error(exc, "恢复从站") from exc
            return True
        slave = self._slave(position)
        self._invalidate_mapping()
        return bool(slave.recover(timeout_us))

    @staticmethod
    def _normalize_error(exc: Exception, operation: str) -> Exception:
        if isinstance(exc, (
            RustNotSent, RustUnconfirmed, RustTransitionTimeout, RustAlError, RustLayoutError,
            RustUnsupportedLayoutError, RustNotInCycle, RustOutputLength, RustNotConfigured,
        )):
            wrapped = type(exc)(str(exc))
            for key in ("kind", "position", "from_state", "to_state", "al_status", "al_code"):
                if hasattr(exc, key):
                    setattr(wrapped, key, getattr(exc, key))
            return wrapped
        if isinstance(exc, RustStationAddressError):
            position = getattr(exc, "position", None)
            if position is not None:
                return TopologyChangedError(f"无法确认从站 {position} 的通信地址，请重新扫描。")
            return TopologyChangedError(str(exc))
        abort = getattr(exc, "abort_code", None)
        desc = getattr(exc, "desc", None) or getattr(exc, "message", None) or str(exc)
        suffix = f" (0x{abort:08X})" if abort is not None else ""
        return CommunicationError(f"{operation} failed{suffix}: {desc}")

    def _rust_coe_channel(self, position: int) -> RustBusTransport:
        channel = self._passive
        assert isinstance(channel, RustBusTransport)
        if not any(slave.position == position for slave in self._slaves):
            raise CommunicationError(f"从站 {position} 未扫描，请先扫描总线")
        raw, _ = self._read_al(position)
        state = EtherCatState(raw & 0x0F)
        if state not in (EtherCatState.PRE_OP, EtherCatState.SAFE_OP, EtherCatState.OP):
            raise CommunicationError(f"从站 {position} 处于 {state.label}，请先将它切换到 PRE-OP")
        return channel

    def sdo_read(self, position: int, index: int, subindex: int, size: int = 0) -> bytes:
        if self.rust_engine:
            channel = self._rust_coe_channel(position)
            try:
                return channel.sdo_read(position, index, subindex, size)
            except (PassiveDiscoveryError, ValueError) as exc:
                raise self._normalize_error(exc, f"SDO read 0x{index:04X}:{subindex:02X}") from exc
        slave = self._slave(position)
        try:
            return slave.sdo_read(index, subindex, size=size, ca=False, release_gil=True)
        except Exception as exc:
            raise self._normalize_error(exc, f"SDO read 0x{index:04X}:{subindex:02X}") from exc

    def sdo_write(self, position: int, index: int, subindex: int, data: bytes) -> None:
        rust_channel = self._rust_coe_channel(position) if self.rust_engine else None
        slave = self._slave(position) if rust_channel is None else None
        if 0x1600 <= index <= 0x1BFF or index in (0x1C12, 0x1C13):
            self._invalidate_mapping()
        operation = f"SDO write 0x{index:04X}:{subindex:02X}"
        if rust_channel is None:
            try:
                slave.sdo_write(index, subindex, bytes(data), ca=False, release_gil=True)
            except Exception as exc:
                raise self._normalize_error(exc, operation) from exc
            return
        try:
            rust_channel.sdo_write(position, index, subindex, data)
        except (PassiveDiscoveryError, ValueError) as exc:
            raise self._normalize_error(exc, operation) from exc

    def read_object_dictionary(self, position: int) -> list[ObjectDictionaryEntry]:
        if self.rust_engine:
            channel = self._rust_coe_channel(position)
            try:
                return channel.read_object_dictionary(position)
            except (PassiveDiscoveryError, ValueError) as exc:
                raise self._normalize_error(exc, "CoE SDO Info object dictionary") from exc
        slave = self._slave(position)
        result: list[ObjectDictionaryEntry] = []
        try:
            for obj in slave.od:
                entries = obj.entries
                for subindex, entry in enumerate(entries):
                    if entry.data_type > 0 and entry.bit_length > 0:
                        result.append(
                            ObjectDictionaryEntry(
                                obj.index,
                                subindex,
                                entry.name or obj.name,
                                entry.data_type,
                                entry.bit_length,
                                entry.obj_access,
                            )
                        )
        except Exception as exc:
            raise self._normalize_error(exc, "CoE SDO Info object dictionary") from exc
        return result

    def read_pdo_mapping(self, position: int, direction: PdoDirection) -> list[PdoEntry]:
        if self.rust_engine:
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

    @property
    def pdo_mapped(self) -> bool:
        if self.rust_engine:
            return bool(self._slaves)
        return self._mapped and bool(self._require_master().slaves)

    def map_process_data(self, *, _request: _StateRequest | None = None) -> int:
        master = self._require_master()
        self._ensure_operational(manual_state_change=True, _request=_request)
        if self._mapped:
            return sum(len(slave.input) + len(slave.output) for slave in master.slaves)
        if self._mapping_attempted:
            # config_map appends FMMUs; config_init resets SOEM's allocation context.
            self._config_init(manual_state_change=True, _request=_request)
        if _request is None:
            self.request_state(None, EtherCatState.PRE_OP, DEFAULT_STATE_TRANSITION_TIMEOUT_US)
        else:
            self.request_state(
                None, EtherCatState.PRE_OP, _request.remaining_us(), process_data=False, _request=_request,
            )
            _request.begin("pdo_mapping", EtherCatState.SAFE_OP, tuple(info.position for info in self._slaves))
            _request.remaining_us()
        manual = master.manual_state_change
        try:
            # The caller explicitly requests SAFEOP after configuration succeeds.
            master.manual_state_change = True
            self._mapping_attempted = True
            with self._configuration_timeouts(_request):
                size = int(master.config_map())
        except StateTransitionTimeoutError:
            raise
        except Exception as exc:
            raise self._normalize_error(exc, "PDO mapping") from exc
        finally:
            master.manual_state_change = manual
        self._mapped = True
        if _request is not None:
            _request.remaining_us()
        if self._passive is not None:
            deadline = _request.deadline if _request is not None else None
            self._slaves = [self._sm_info(info, deadline=deadline) for info in self._slaves]
            return size
        resolved: list[SlaveInfo] = []
        for info, slave in zip(self._slaves, master.slaves, strict=True):
            mapped_input = len(slave.input)
            mapped_output = len(slave.output)
            fallback_input = mapped_input == 0 and info.input_size not in (None, 0)
            fallback_output = mapped_output == 0 and info.output_size not in (None, 0)
            resolved.append(
                replace(
                    info,
                    input_size=info.input_size if fallback_input else mapped_input,
                    output_size=info.output_size if fallback_output else mapped_output,
                    pdo_size_source=(
                        info.pdo_size_source
                        if fallback_input or fallback_output
                        else "mapped"
                    ),
                )
            )
        self._slaves = resolved
        for info in self._slaves:
            self._pdo_size_cache[
                (info.identity.vendor_id, info.identity.product_code, info.identity.revision)
            ] = (info.input_size, info.output_size)
        return size

    def _invalidate_mapping(self) -> None:
        self._mapped = False
        self._slaves = [
            replace(info, pdo_size_source="cache")
            if info.pdo_size_source == "mapped" else info
            for info in self._slaves
        ]

    def exchange_process_data(self, timeout_us: int) -> ProcessDataSnapshot:
        if self.rust_engine:
            snapshot = self._rust_latest_snapshot
            channel = self._passive
            if snapshot is None and isinstance(channel, RustBusTransport):
                snapshot = channel.latest_process_data()
            if snapshot is None:
                raise CommunicationError("尚无周期过程数据")
            return snapshot
        master = self._require_master()
        if not self._mapped:
            raise CommunicationError("Process data is not mapped")
        master.send_processdata(release_gil=True)
        actual = int(master.receive_processdata(timeout_us, release_gil=True))
        expected = int(master.expected_wkc)
        self._cycle_count += 1
        if actual <= 0:
            self._timeouts += 1
        if actual != expected:
            self._wkc_errors += 1
            self._consecutive += 1
        else:
            self._consecutive = 0
        return ProcessDataSnapshot(
            tuple(s.input for s in master.slaves),
            tuple(s.output for s in master.slaves),
            actual,
            expected,
            self._cycle_count,
            self._timeouts,
            self._wkc_errors,
            self._consecutive,
            time.time(),
        )

    def set_output(self, position: int, data: bytes) -> None:
        if self.rust_engine:
            channel = self._passive
            if not isinstance(channel, RustBusTransport):
                raise CommunicationError(f"从站 {position} 不可用")
            if not any(info.position == position for info in self._slaves):
                raise CommunicationError(f"从站 {position} 不可用")
            try:
                channel.set_output(position, bytes(data))
            except (RustNotSent, RustNotInCycle, RustOutputLength):
                raise
            except PassiveDiscoveryError as exc:
                raise self._normalize_error(exc, "设置输出") from exc
            return
        slave = self._slave(position)
        expected = len(slave.output)
        if len(data) != expected:
            raise ValueError(f"Output must be exactly {expected} bytes")
        slave.output = bytes(data)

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
                    f"EEPROM read word 0x{word_address:04X} "
                    f"(0x0502={f'0x{status:04X}' if status is not None else 'unavailable'})",
                ) from exc
        if self.rust_engine:
            raise CommunicationError("未发现可用于 EEPROM 读取的从站")
        slave = self._slave(position)
        timeout_us = 20_000
        status: int | None = None
        restore: int | None = None
        active_word = word_address
        try:
            status = self._read_eeprom_status(slave, timeout_us)
            ownership = slave._fprd(0x0500, 2, timeout_us)
            if len(ownership) != 2:
                raise CommunicationError("EEPROM 控制权读取不完整")
            restore = ownership[0] & 3
            if ownership[1] & 1:
                restore = (restore | 1) & ~2
            slave._fpwr(0x0500, b"\x02", timeout_us)
            slave._fpwr(0x0500, b"\x00", timeout_us)
            access = slave._fprd(0x0500, 2, timeout_us)
            if len(access) != 2 or access[0] & 1 or access[1] & 1:
                raise CommunicationError("未取得 EEPROM 读取控制权")
            status = self._read_eeprom_status(slave, timeout_us)
            deadline = time.monotonic() + 0.02
            while status & 0x8000:
                if time.monotonic() >= deadline:
                    raise CommunicationError("EEPROM Busy 超时")
                status = self._read_eeprom_status(slave, timeout_us)
            if status & 0x6000:
                slave._fpwr(0x0502, b"\x00\x00", timeout_us)
                status = self._read_eeprom_status(slave, timeout_us)
                if status & 0x6000:
                    raise CommunicationError("EEPROM 错误位未清除")
            read_size = 8 if status & 0x40 else 4
            result = bytearray()
            while len(result) < byte_count:
                active_word = word_address + len(result) // 2
                slave._fpwr(0x0504, active_word.to_bytes(4, "little"), timeout_us)
                slave._fpwr(0x0502, b"\x00\x01", timeout_us)
                deadline = time.monotonic() + 0.02
                while True:
                    status = self._read_eeprom_status(slave, timeout_us)
                    if not status & 0x8000:
                        break
                    if time.monotonic() >= deadline:
                        raise CommunicationError("EEPROM Busy 超时")
                if status & 0x6000:
                    raise CommunicationError("EEPROM 命令或写保护错误")
                chunk_size = min(read_size, byte_count - len(result))
                chunk = slave._fprd(0x0508, chunk_size, timeout_us)
                if len(chunk) != chunk_size:
                    raise CommunicationError("EEPROM 数据回读不完整")
                result.extend(chunk)
            # pySOEM _fprd/_fpwr raise WkcError unless the actual WKC is exactly 1.
            return EepromReadback(bytes(result), 1, status)
        except Exception as exc:
            raise self._normalize_error(
                exc,
                f"EEPROM read word 0x{active_word:04X} (FPRD/FPWR WKC must equal 1; "
                f"0x0502={f'0x{status:04X}' if status is not None else 'unavailable'})",
            ) from exc
        finally:
            if restore is not None:
                try:
                    slave._fpwr(0x0500, bytes([restore]), timeout_us)
                    actual = slave._fprd(0x0500, 1, timeout_us)
                    if len(actual) != 1 or actual[0] & 3 != restore:
                        raise CommunicationError("EEPROM 控制权归还复核失败")
                except Exception as exc:
                    raise CommunicationError(f"EEPROM 控制权归还失败：{exc}") from exc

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
                raise self._normalize_error(exc, f"EEPROM write word 0x{word_address:04X}") from exc
            return
        if self.rust_engine:
            raise CommunicationError("未发现可用于 EEPROM 写入的从站")
        slave = self._slave(position)
        try:
            slave.eeprom_write(word_address, bytes(data))
        except Exception as exc:
            raise self._normalize_error(exc, f"EEPROM write word 0x{word_address:04X}") from exc

    def register_read(self, position: int, address: int, size: int, timeout_us: int) -> bytes:
        if not 1 <= size <= 256 or not 0 <= address <= 0xFFFF or address + size > 0x10000:
            raise ValueError("Register range is invalid")
        master = self._require_connection()
        if self._passive is not None and (self._slaves or master is None):
            if not 1 <= position <= len(self._slaves):
                raise CommunicationError(f"从站 {position} 不可用")
            try:
                read = self._passive.station_read if isinstance(self._passive, RustBusTransport) else self._passive.aprd
                data, wkc = read(position, address, size, timeout_us)
            except PassiveDiscoveryError as exc:
                raise self._normalize_error(exc, f"APRD 0x{address:04X}") from exc
            if wkc != 1 or len(data) != size:
                raise CommunicationError(f"APRD 0x{address:04X} WKC={wkc}，读取长度 {len(data)}/{size}")
            return data
        slave = self._slave(position)
        try:
            return slave._fprd(address, size, timeout_us)
        except Exception as exc:
            raise self._normalize_error(exc, f"FPRD 0x{address:04X}") from exc

    def register_read_many(self, position: int, requests: list[tuple[int, int]], timeout_us: int) -> list[RegisterRead]:
        """Read independent registers in one positional EtherCAT frame."""
        self._require_connection()
        if self._passive is None or not 1 <= position <= len(self._slaves):
            raise CommunicationError(f"从站 {position} 的寄存器通道不可用")
        started = time.perf_counter()
        try:
            if isinstance(self._passive, RustBusTransport):
                replies = self._passive.station_read_many(position, requests, timeout_us)
            else:
                replies = self._passive.read_many(0x01, 1 - position, requests, timeout_us)
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, "APRD register frame") from exc
        elapsed = (time.perf_counter() - started) * 1000
        timestamp = time.time()
        return [RegisterRead(position, address, data, wkc, elapsed, timestamp)
                for (address, _size), (data, wkc) in zip(requests, replies, strict=True)]

    def register_write_raw(self, position: int, address: int, data: bytes, timeout_us: int) -> int:
        """Send one positional write and retain its WKC, including zero responses."""
        if not 1 <= len(data) <= 256 or not 0 <= address < address + len(data) <= 0x10000:
            raise ValueError("Register range is invalid")
        if address <= 0x0040 < address + len(data):
            self._write_fingerprints.clear()
        self._require_connection()
        if self._passive is None or not 1 <= position <= len(self._slaves):
            raise CommunicationError(f"从站 {position} 的寄存器通道不可用")
        if address < 0x0900 and address + len(data) > 0x0600:
            self._invalidate_mapping()
        try:
            return self._passive.write(0x02, 1 - position, address, bytes(data), timeout_us)
        except RustNotSent:
            raise
        except PassiveDiscoveryError as exc:
            raise self._normalize_error(exc, f"APWR 0x{address:04X}") from exc

    def register_write(self, position: int, address: int, data: bytes, timeout_us: int) -> None:
        if not data or not 0 <= address <= 0xFFFF or address + len(data) > 0x10000:
            raise ValueError("Register range is invalid")
        if address <= 0x0040 < address + len(data):
            self._write_fingerprints.clear()
        if address < 0x0900 and address + len(data) > 0x0600:
            self._invalidate_mapping()
        self._require_connection()
        if self._passive is not None and self._slaves:
            if not 1 <= position <= len(self._slaves):
                raise CommunicationError(f"从站 {position} 不可用")
            try:
                self._passive.apwr(position, address, bytes(data), timeout_us)
            except PassiveDiscoveryError as exc:
                raise self._normalize_error(exc, f"APWR 0x{address:04X}") from exc
            return
        if self.rust_engine:
            raise CommunicationError(f"从站 {position} 的寄存器通道不可用")
        slave = self._slave(position)
        try:
            slave._fpwr(address, bytes(data), timeout_us)
        except Exception as exc:
            raise self._normalize_error(exc, f"FPWR 0x{address:04X}") from exc
