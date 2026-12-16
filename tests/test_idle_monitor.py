from __future__ import annotations

import threading
from dataclasses import replace

import pytest

from ethercat_debug_tool.backends.ethercat_backend import EthercatBackend
from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.backends.passive_discovery import PassiveNoResponse
from ethercat_debug_tool.backends.rust_bus import RustBusTransport
from ethercat_debug_tool.bridge import BridgeRuntime
from ethercat_debug_tool.models import BackendMode, EtherCatState
from ethercat_debug_tool.worker.ethercat_worker import EtherCatWorker


class ProbeTransport(RustBusTransport):
    def __init__(self, values=None, *, failed=False):
        super().__init__("test")
        self.failed = failed
        self.calls = []
        self.values = values if values is not None else [(b"\x12\x00", 1), (b"\x11\x00", 1)]

    def read_many(self, command, adp, requests, timeout_us):
        self.calls.append((command, adp, requests, timeout_us))
        if adp == 0 and self.failed:
            raise PassiveNoResponse("无响应")
        return self.values


def test_probe_is_read_only_and_continues_after_one_slave_times_out():
    backend = EthercatBackend()
    backend._connected = True
    backend._slaves = MockBackend()._slaves[:2]
    backend._passive = ProbeTransport(failed=True)
    initial = backend._slaves[0]
    states = backend.probe_states()
    assert states[0].state_error and states[0].state == initial.state
    assert states[0].state_error_kind == "no_response"
    assert states[0].raw_state is None and states[0].observed_al_status is None
    assert states[0].last_confirmed_state == initial.state
    assert states[1].state is EtherCatState.PRE_OP
    assert states[1].raw_state == 0x12 and states[1].al_status == 0x11
    assert not states[1].state_error
    assert backend._passive.calls == [
        (0x01, 0, [(0x0130, 2), (0x0134, 2)], 2000),
        (0x01, -1, [(0x0130, 2), (0x0134, 2)], 2000),
    ]
    backend._passive.failed = False
    restored = backend.probe_states()
    assert not restored[0].state_error
    assert restored[0].state is EtherCatState.PRE_OP
    assert restored[0].identity == initial.identity


@pytest.mark.parametrize("values,kind", [
    ([(b"\x02\x00", 0), (b"\x00\x00", 1)], "no_response"),
    ([(b"\x02", 1), (b"\x00\x00", 1)], "read_failed"),
    ([(b"\x00\x00", 1), (b"\x00\x00", 1)], "invalid_state"),
    ([(b"\x00\x16", 1), (b"\x00\x16", 1)], "invalid_state"),
])
def test_probe_never_presents_invalid_responses_as_online(values, kind):
    backend = EthercatBackend()
    backend._connected = True
    backend._slaves = MockBackend()._slaves[:1]
    backend._passive = ProbeTransport(values)
    info = backend.probe_states()[0]
    assert info.state_error
    assert info.state_error_kind == kind
    if kind == "invalid_state":
        assert info.raw_state == int.from_bytes(values[0][0], "little")
        assert info.observed_al_status == int.from_bytes(values[1][0], "little")


def test_invalid_state_keeps_last_confirmation_across_probes_and_clears_on_recovery():
    backend = EthercatBackend()
    backend._connected = True
    initial = replace(MockBackend()._slaves[0], state=EtherCatState.PRE_OP, raw_state=2, al_status=0)
    backend._slaves = [initial]
    values = [(b"\x00\x16", 1), (b"\x00\x16", 1)]
    backend._passive = ProbeTransport(values)
    for _ in range(2):
        info = backend.probe_states()[0]
        assert info.last_confirmed_state is EtherCatState.PRE_OP
        assert info.last_confirmed_raw_state == 2 and info.last_confirmed_al_status == 0
        assert info.raw_state == 0x1600 and info.observed_al_status == 0x1600
    values[:] = [(b"\x04\x00", 1), (b"\x00\x00", 1)]
    info = backend.probe_states()[0]
    assert info.state is EtherCatState.SAFE_OP and info.last_confirmed_state is EtherCatState.SAFE_OP
    assert info.state_error is None and info.state_error_kind is None


class Writer:
    def __init__(self):
        self.events = []
        self.changed = threading.Event()

    def event(self, kind, payload, session_id=None):
        self.events.append((kind, payload, session_id))
        if kind == "slave_state_observation_changed":
            self.changed.set()


class SwitchableBackend(MockBackend):
    failed = False
    probes = 0

    def probe_states(self):
        self.probes += 1
        return [replace(info, state_error="无响应" if self.failed and info.position == 1 else None)
                for info in self._slaves]


def make_runtime(monkeypatch, tmp_path, *, background=False):
    backend = SwitchableBackend()
    worker = EtherCatWorker(lambda: backend)
    worker.start()
    monkeypatch.setattr(BridgeRuntime, "_new_worker", staticmethod(lambda mode: worker))
    if not background:
        monkeypatch.setattr(BridgeRuntime, "_idle_monitor_loop", lambda self: None)
    writer = Writer()
    runtime = BridgeRuntime(writer, BackendMode.DEMO, audit_path=tmp_path / "audit.jsonl")
    runtime.dispatch("connect", {"adapter": "demo0"})
    runtime.dispatch("scan", {})
    return runtime, backend, writer


def test_idle_monitor_preserves_session_and_only_notifies_changes(monkeypatch, tmp_path):
    runtime, backend, writer = make_runtime(monkeypatch, tmp_path)
    try:
        session = runtime.session_id
        backend.failed = True
        runtime._probe_idle_bus()
        assert runtime.slaves[0].state_error
        assert not runtime.slaves[1].state_error
        revision = runtime.snapshot()["revision"]
        runtime._probe_idle_bus()
        assert runtime.snapshot()["revision"] == revision
        backend.failed = False
        runtime._probe_idle_bus()
        assert not runtime.slaves[0].state_error
        assert runtime.session_id == session
        changes = [(payload, sid) for kind, payload, sid in writer.events
                   if kind == "slave_state_observation_changed"]
        assert changes == [({"unavailable": [1], "restored": []}, session),
                           ({"unavailable": [], "restored": [1]}, session)]
    finally:
        runtime.shutdown()


def test_idle_monitor_skips_busy_exclusive_cyclic_and_disconnected_states(monkeypatch, tmp_path):
    runtime, backend, _ = make_runtime(monkeypatch, tmp_path)
    try:
        runtime._command_lock.acquire()
        try:
            runtime._probe_idle_bus()
        finally:
            runtime._command_lock.release()
        runtime._eeprom_exclusive = True
        runtime._probe_idle_bus()
        runtime._eeprom_exclusive = False
        runtime.master_state.cycle_started(runtime.slaves)
        runtime._probe_idle_bus()
        runtime.master_state.cycle_stopped(runtime.slaves)
        runtime.dispatch("disconnect", {})
        runtime._probe_idle_bus()
        assert backend.probes == 0
    finally:
        runtime.shutdown()


def test_background_monitor_detects_loss_and_return_without_user_operations(monkeypatch, tmp_path):
    runtime, backend, writer = make_runtime(monkeypatch, tmp_path, background=True)
    try:
        backend.failed = True
        assert writer.changed.wait(2)
        assert runtime.slaves[0].state_error
        writer.changed.clear()
        backend.failed = False
        assert writer.changed.wait(2)
        assert not runtime.slaves[0].state_error
    finally:
        runtime.shutdown()
    assert not runtime._idle_monitor.is_alive()
