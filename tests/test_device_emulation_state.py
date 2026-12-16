from __future__ import annotations

import pytest

from ethercat_debug_tool.backends.ethercat_backend import (
    EthercatBackend,
    StateRequestFailure,
)
from ethercat_debug_tool.backends.passive_discovery import PassiveDiscoveryError
from ethercat_debug_tool.models import EtherCatState, SlaveIdentity, SlaveInfo
from ethercat_debug_tool.services.register_service import ResetService


class AlTransport:
    def __init__(
        self, configuration: int, state: int, code: int = 0, *, mailbox_ready: bool = True
    ) -> None:
        self.configuration = configuration
        self.state = state
        self.code = code
        self.mailbox_ready = mailbox_ready
        self.pending_al = False
        self.reject_op = False
        self.writes: list[int] = []
        self.eeprom_writes: list[tuple[int, bytes]] = []
        self.reset_bytes: list[bytes] = []

    def aprd(self, position: int, address: int, size: int, timeout_us: int | None = None) -> tuple[bytes, int]:
        assert position == 1
        if address == 0x0800:
            return (bytes.fromhex("00108000260001008010800022000100") if self.mailbox_ready else bytes(16)), 1
        if address == 0x0220:
            return int(self.pending_al).to_bytes(size, "little"), 1
        if address == 0x0005:
            return b"\x02", 1
        value = {0x0141: self.configuration, 0x0130: self.state, 0x0134: self.code, 0x0502: 0x00C0}[address]
        return value.to_bytes(size, "little"), 1

    def write(self, command: int, adp: int, address: int, data: bytes, timeout_us: int | None = None) -> int:
        # The final reset byte goes through the raw write path.
        assert (command, adp, address) == (0x02, 0, 0x0040)
        self.reset_bytes.append(data)
        return 1

    def read_mailbox_sm_config(self, position: int, deadline: float) -> bytes:
        assert position == 1
        return bytes.fromhex("00108000260001008010800022000100")

    def apwr(self, position: int, address: int, data: bytes, timeout_us: int | None = None) -> None:
        if (position, address) == (1, 0x0040):
            self.reset_bytes.append(data)
            return
        if address in (0x0806, 0x080E, 0x0500):
            return
        if address == 0x0800:
            self.mailbox_ready = True
            return
        assert (position, address) == (1, 0x0120)
        if self.pending_al and (self.configuration & 1) == 0:
            raise PassiveDiscoveryError("APWR 0x0120 写入失败，WKC=0")
        value = int.from_bytes(data, "little")
        self.writes.append(value)
        if value == int(EtherCatState.OP) and self.reject_op:
            self.state |= 0x10
            self.code = 0x0011
            return
        self.state = value if self.configuration & 1 else value & 0x0F
        if (self.configuration & 1) == 0 and value & 0x10:
            self.code = 0

    def eeprom_read(self, position: int, word_address: int, word_count: int) -> bytes:
        assert position == 1
        return bytes(range(word_address * 2, word_address * 2 + word_count * 2))

    def eeprom_write(self, position: int, word_address: int, data: bytes) -> None:
        assert position == 1
        self.eeprom_writes.append((word_address, data))


class AlSlave:
    name = "Slave"
    man = id = rev = 1
    input = output = b""

    def __init__(self, master: AlMaster) -> None:
        self.master = master
        self.state = master.transport.state
        self.al_status = master.transport.code

    def write_state(self) -> int:
        self.master.transport.apwr(1, 0x0120, int(self.state).to_bytes(2, "little"))
        return 1

    def state_check(self, expected: int, timeout_us: int) -> int:
        self.master.read_state()
        return self.state & 0x0F


class AlMaster:
    manual_state_change = False

    def __init__(self, transport: AlTransport) -> None:
        self.transport = transport
        self.slaves: list[AlSlave] = []
        self.config_init_calls: list[bool] = []

    def config_init(self, *_args: object, **_kwargs: object) -> int:
        self.config_init_calls.append(self.manual_state_change)
        self.transport.apwr(1, 0x0120, b"\x01\x00")
        if not self.manual_state_change:
            self.transport.apwr(1, 0x0120, b"\x12\x00")
        self.transport.mailbox_ready = True
        self.slaves = [AlSlave(self)]
        return 1

    def read_state(self) -> None:
        for slave in self.slaves:
            slave.state = self.transport.state
            slave.al_status = self.transport.code


def backend(
    configuration: int, state: int, code: int = 0, *, mailbox_ready: bool = True
) -> tuple[EthercatBackend, AlTransport, AlMaster]:
    transport = AlTransport(configuration, state, code, mailbox_ready=mailbox_ready)
    master = AlMaster(transport)
    result = EthercatBackend()
    result._connected = True
    result._passive = transport
    result._master = master
    result._master_open = True
    result._slaves = [
        SlaveInfo(1, "Slave", SlaveIdentity(1, 1, 1), EtherCatState(state & 0x0F), code, 0, 0)
    ]
    return result, transport, master


@pytest.mark.parametrize("process_data", [False, True])
def test_emulated_preop_and_init_never_initialize_soem(process_data: bool) -> None:
    device, transport, master = backend(0x0F, 1)
    assert device.request_state(1, EtherCatState.PRE_OP, 1000, process_data=process_data)[0].raw_state == 2
    assert device.request_state(1, EtherCatState.INIT, 1000, process_data=process_data)[0].raw_state == 1
    assert transport.writes == [2, 1]
    assert master.config_init_calls == []


def test_emulated_clear_error_writes_state_without_ack() -> None:
    device, transport, master = backend(0x0F, 0x12)
    assert device.clear_error(1, 1000)[0].raw_state == 2
    assert transport.writes == [2]
    assert master.config_init_calls == []


def test_standard_clear_error_uses_ack_without_soem_initialization() -> None:
    device, transport, master = backend(0, 0x12, 0x16)
    assert device.clear_error(1, 1000)[0].raw_state == 2
    assert transport.writes == [0x12]
    assert master.config_init_calls == []


def test_standard_preop_uses_existing_mailbox_without_soem_initialization() -> None:
    device, transport, master = backend(0, 1)
    assert device.request_state(1, EtherCatState.PRE_OP, 1000, process_data=False)[0].raw_state == 2
    assert transport.writes == [2]
    assert master.config_init_calls == []


def test_pending_al_event_does_not_trigger_soem_initialization() -> None:
    device, transport, master = backend(0, 1, mailbox_ready=False)
    transport.pending_al = True
    with pytest.raises(StateRequestFailure) as caught:
        device.request_state(1, EtherCatState.PRE_OP, 1000, process_data=False)
    assert caught.value.timed_out
    assert caught.value.phase == "transition"
    assert caught.value.target is EtherCatState.PRE_OP
    assert transport.writes == []
    assert master.config_init_calls == []


def test_emulated_error_confirmation_preserves_al_code_after_error_bit_clears() -> None:
    device, transport, master = backend(0x0F, 0x12, 0x16)
    info = device.clear_error(1, 1000)[0]
    assert (info.raw_state, info.al_status) == (2, 0x16)
    assert transport.writes == [2]
    assert master.config_init_calls == []


def test_standard_state_request_reports_rejected_al_write() -> None:
    device, transport, master = backend(0, 1)
    master.slaves = [AlSlave(master)]

    def reject_write(*args):
        raise PassiveDiscoveryError("APWR 0x0120 写入失败，WKC=0")

    transport.apwr = reject_write
    with pytest.raises(StateRequestFailure, match="AL Control 写入失败.*WKC=0"):
        device.request_state(1, EtherCatState.PRE_OP, 1000, process_data=False)
    assert transport.writes == []


@pytest.fixture
def state_clock(monkeypatch):
    from ethercat_debug_tool.backends import ethercat_backend

    class Clock:
        now = 0.0
        on_sleep = staticmethod(lambda: None)

        def sleep(self, seconds):
            self.now += seconds
            self.on_sleep()

    clock = Clock()
    monkeypatch.setattr(ethercat_backend.time, "monotonic", lambda: clock.now)
    monkeypatch.setattr(ethercat_backend.time, "sleep", clock.sleep)
    return clock


def test_pending_al_timeout_never_writes_or_initializes(state_clock):
    device, transport, master = backend(0, 1, mailbox_ready=False)
    device._master_open = False
    transport.pending_al = True
    with pytest.raises(StateRequestFailure) as caught:
        device.request_state(1, EtherCatState.SAFE_OP, 2_000_000, process_data=False)
    assert state_clock.now == pytest.approx(2)
    assert caught.value.timed_out and caught.value.target is EtherCatState.PRE_OP
    assert caught.value.sources == {1: EtherCatState.INIT}
    assert transport.writes == master.config_init_calls == []
    assert not device._master_open


def test_request_to_current_state_does_not_fill_al_mailbox(state_clock):
    device, transport, master = backend(0, 1)
    transport.pending_al = True
    assert device.request_state(1, EtherCatState.INIT, 2_000_000, process_data=False)[0].state is EtherCatState.INIT
    assert state_clock.now == 0 and transport.writes == master.config_init_calls == []


def test_earlier_pending_request_reaching_target_is_success(state_clock):
    device, transport, master = backend(0, 1)
    transport.pending_al = True
    state_clock.on_sleep = lambda: setattr(transport, "state", 2)
    assert device.request_state(1, EtherCatState.PRE_OP, 2_000_000, process_data=False)[0].state is EtherCatState.PRE_OP
    assert transport.writes == master.config_init_calls == []


def test_pending_wait_and_transition_share_deadline(state_clock):
    device, transport, master = backend(0, 1)
    transport.pending_al = True
    state_clock.on_sleep = lambda: setattr(transport, "pending_al", state_clock.now < 1.2)
    transport.apwr = lambda position, address, data, timeout_us=None: transport.writes.append(int.from_bytes(data, "little"))
    with pytest.raises(StateRequestFailure) as caught:
        device.request_state(1, EtherCatState.PRE_OP, 2_000_000, process_data=False)
    assert state_clock.now == pytest.approx(2, abs=0.001)
    assert caught.value.timed_out and transport.writes == [2]
    assert master.config_init_calls == []


def test_manual_state_uses_live_registers_over_stale_native_state(state_clock):
    device, transport, master = backend(0, 1, mailbox_ready=False)
    master.slaves = [AlSlave(master)]
    master.slaves[0].state = 0
    master.read_state = lambda: pytest.fail("reading stale native state")
    assert device.request_state(1, EtherCatState.PRE_OP, 2_000_000, process_data=False)[0].state is EtherCatState.PRE_OP
    assert master.config_init_calls == [] and transport.writes == [2]


def test_state_read_failure_stops_before_any_write(state_clock):
    device, transport, master = backend(0, 1)
    read = transport.aprd

    def fail_read(position, address, size, timeout_us=None):
        if address == 0x0130:
            raise PassiveDiscoveryError("no response")
        return read(position, address, size, timeout_us)

    transport.aprd = fail_read
    with pytest.raises(StateRequestFailure) as caught:
        device.request_state(1, EtherCatState.PRE_OP, 2_000_000, process_data=False)
    assert caught.value.read_failed and not caught.value.timed_out
    assert transport.writes == master.config_init_calls == []


def test_status_and_eeprom_io_ignore_stale_native_slave_context() -> None:
    device, transport, master = backend(0x0F, 2)
    master.slaves = [AlSlave(master)]
    master.slaves[0].state = 0
    master.read_state = lambda: pytest.fail("native fixed-address state read")  # type: ignore[method-assign]
    assert device.read_states()[0].state is EtherCatState.PRE_OP
    assert device.eeprom_read_block(1, 1, 4).data == b"\x02\x03\x04\x05"
    device.eeprom_write(1, 1, b"\xAA\xBB")
    assert ResetService(device).reset_ecat(1) == (True, True, True)
    assert transport.eeprom_writes == [(1, b"\xAA\xBB")]
    assert transport.reset_bytes == [b"R", b"E", b"S"]
    assert master.config_init_calls == []


def test_invalid_al_status_does_not_replace_last_known_state_with_none() -> None:
    device, transport, _ = backend(0x0F, 2)
    transport.state = 0
    with pytest.raises(Exception, match="AL 状态值无效：0x0000"):
        device.read_states()
    assert device._slaves[0].state is EtherCatState.PRE_OP


@pytest.mark.parametrize("failure", ["timeout", "wkc", "invalid"])
def test_state_read_recovers_without_writes_or_exposing_transient_failure(monkeypatch, failure):
    device, transport, _ = backend(0x0F, 2)
    read = transport.aprd
    attempts = 0

    def transient_read(position, address, size, timeout_us=None):
        nonlocal attempts
        if address == 0x0130:
            attempts += 1
            if attempts < 3:
                if failure == "timeout":
                    raise PassiveDiscoveryError("timeout")
                return bytes(2), 0 if failure == "wkc" else 1
        return read(position, address, size, timeout_us)

    monkeypatch.setattr(transport, "aprd", transient_read)
    info = device.read_states()[0]
    assert attempts == 3 and info.state is EtherCatState.PRE_OP
    assert info.state_error is None and not transport.writes


def test_manual_request_accepts_al_flags_and_retains_warning_code(state_clock):
    device, transport, master = backend(0, 0x62, 0x1234)
    info = device.request_state(1, EtherCatState.PRE_OP, 2_000_000, process_data=False)[0]
    assert (info.raw_state, info.al_status) == (0x62, 0x1234)
    assert transport.writes == master.config_init_calls == []


def test_state_request_recomputes_single_frame_budget(state_clock):
    device, transport, _ = backend(0, 1)
    read, write = transport.aprd, transport.apwr
    budgets = []

    def timed_read(position, address, size, timeout_us):
        budgets.append(timeout_us)
        state_clock.now += 0.05
        return read(position, address, size, timeout_us)

    def timed_write(position, address, data, timeout_us):
        budgets.append(timeout_us)
        state_clock.now += 0.05
        return write(position, address, data, timeout_us)

    transport.aprd, transport.apwr = timed_read, timed_write
    assert device.request_state(1, EtherCatState.PRE_OP, 2_000_000, process_data=False)[0].state is EtherCatState.PRE_OP
    assert transport.writes == [2]
    assert budgets[0] == 2_000_000
    assert all(0 < later < earlier for earlier, later in zip(budgets, budgets[1:]))


@pytest.mark.parametrize(("initial", "expected"), [
    (1, EtherCatState.INIT), (2, EtherCatState.PRE_OP),
])
def test_raw_reconfig_is_targeted_and_caps_state_at_preop(monkeypatch, initial, expected):
    device, transport, master = backend(0, initial)
    mailbox = bytes.fromhex("00108000260001008010800022000100")
    frames = []
    apwr = transport.apwr

    def write(position, address, data, timeout_us=None):
        assert position == 1
        frames.append((address, data))
        if address == 0x0120:
            apwr(position, address, data, timeout_us)

    def read_mailbox(position, deadline):
        assert position == 1 and transport.state == 1
        return mailbox

    monkeypatch.setattr(transport, "apwr", write)
    monkeypatch.setattr(transport, "read_mailbox_sm_config", read_mailbox, raising=False)
    result = device.reconfig_with_result(1, 2_000_000)
    expected_frames = [(0x0120, b"\x18\0")] if initial & 0x10 else []
    expected_frames.append((0x0120, b"\x01\0"))
    if expected is EtherCatState.PRE_OP:
        expected_frames.extend([(0x0806, b"\0"), (0x080E, b"\0"), (0x0800, mailbox),
                                (0x0500, b"\x01"), (0x0120, b"\x02\0")])
    assert frames == expected_frames
    assert result.succeeded and result.target is expected and transport.state == int(expected)
    assert result.notice is None
    assert master.config_init_calls == []


