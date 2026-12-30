from dataclasses import replace
from unittest.mock import Mock

import pytest

from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.backends.passive_discovery import PassiveMediaDisconnected
from ethercat_debug_tool.backends.rust_bus import RustCoeInfoUnavailable, RustNotSent, RustSdoAbort
from ethercat_debug_tool.bridge import BridgeRuntime, _json_value, _structured_error
from ethercat_debug_tool.esi import EsiEntry, EsiParser, EsiPdo
from ethercat_debug_tool.master_state import StaleMasterSession
from ethercat_debug_tool.models import EtherCatState

PREOP, SAFEOP, OP = EtherCatState.PRE_OP, EtherCatState.SAFE_OP, EtherCatState.OP
PARAMS = {
    "position": 1, "expected_rx": [0x1600], "expected_tx": [0x1A00],
    "rx": [0x1601], "tx": [0x1A01], "cycle_period_ms": 10, "sync": {"1": {"mode": "sm"}},
}


class Servo(MockBackend):
    def __init__(self):
        super().__init__()
        self.events = []
        self.reject = []
        self.fail_state = []

    def request_state(self, position, state, timeout_us, **kwargs):
        self.events.append(("state", position, state, kwargs))
        if self.fail_state and state == self.fail_state[0]:
            self.fail_state.pop(0)
            self._slaves[0] = replace(self._slaves[0], state=PREOP, raw_state=0x12, al_status=0x1D)
            raise RuntimeError("AL error")
        return super().request_state(position, state, timeout_us, **kwargs)

    def sdo_write(self, position, index, subindex, data):
        assert position == 1 and self._slaves[0].raw_state == PREOP
        self.events.append((index, subindex, data))
        if self.reject and (index, subindex) == self.reject[0][:2]:
            raise self.reject.pop(0)[2]
        return super().sdo_write(position, index, subindex, data)


@pytest.fixture
def runtime(tmp_path, monkeypatch):
    backend = Servo()
    app = BridgeRuntime(Mock(), backend_factory=lambda: backend, audit_path=tmp_path / "audit.jsonl")
    monkeypatch.setattr(app, "_matching_esi_device_with_exact", lambda _: (None, False))
    try:
        app.dispatch("connect", {"adapter": "demo0"})
        app.dispatch("scan", {})
        app.dispatch("request_state", {"position": 1, "state": OP})
        backend.events.clear()
        yield app, backend
    finally:
        app.shutdown()


@pytest.fixture
def servo_esi(workspace):
    path = workspace / "xml列表" / "SlaveStackCode_CTT_Cia402.xml"
    if not path.exists():
        pytest.skip("optional local CiA402 ESI fixture is not available")
    return EsiParser().parse(path).devices[0]


def failure(app, **changes):
    with pytest.raises(Exception) as caught:
        app.dispatch("pdo_assign", {**PARAMS, **changes})
    return _structured_error(caught.value, request_id=1, method="pdo_assign",
                             spec=app.registry.require("pdo_assign"), session_id=app.session_id)


def test_slot_presets_and_live_mappings_without_sdo_info(runtime, servo_esi, monkeypatch):
    app, backend = runtime
    monkeypatch.setattr(app, "_matching_esi_device_with_exact", lambda _: (servo_esi, True))
    monkeypatch.setattr(backend, "read_coe_dictionary", Mock(side_effect=RustCoeInfoUnavailable()))
    assert not servo_esi.slots[0][1].rx[0].excludes
    assert "slots" not in _json_value(servo_esi)
    od = backend._sdo[0]
    od[0x1600, 2] = (8).to_bytes(4, "little")
    od[0x1602, 0] = od[0x1A02, 0] = b"\x00"
    result = app.dispatch("pdo_options", {"position": 1})
    assert result["exclusions_known"]
    assert result["presets"] == [
        {"name": "Axis (csv,csp)", "rx": [0x1600], "tx": [0x1A00]},
        {"name": "csp - axis", "rx": [0x1601], "tx": [0x1A01]},
        {"name": "csv -  axis", "rx": [0x1602], "tx": [0x1A02]},
    ]
    rx = result["rx"]
    assert rx["editable"] and rx["max_count"] is None
    assert rx["pdos"][0]["excludes"] == [0x1601, 0x1602]
    assert rx["pdos"][1]["excludes"] == [0x1600, 0x1602]
    assert rx["pdos"][0]["bit_length"] == 24
    assert [(e["index"], e["bit_length"], e["data_type"]) for e in rx["pdos"][0]["entries"]] == [
        (0x6040, 16, "UINT"), (0, 8, None),
    ]
    assert "不能同时" in failure(app, rx=[0x1600, 0x1601])["user_message"]
    assert not backend.events
    od[0x1C12, 0] = b"\x02"
    od[0x1C12, 2] = b"\x10\x16"
    od[0x1610, 0] = b"\x01"
    od[0x1610, 1] = (0x68400010).to_bytes(4, "little")
    result = app.dispatch("pdo_options", {"position": 1})
    assert not result["presets"]
    assert result["rx"]["assigned"] == [0x1600, 0x1610]
    error = failure(app, expected_rx=[0x1600, 0x1610])
    assert "状态字" in error["user_message"] and error["details"]["blocked"] == "drive"
    assert not backend.events


def test_revision_fallback_keeps_names_but_checks_live_pdo_conflicts(runtime, monkeypatch):
    app, backend = runtime
    objects = backend.read_coe_dictionary(1)
    next(obj for obj in objects if obj["index"] == 0x1600)["name"] = ""
    monkeypatch.setattr(backend, "read_coe_dictionary", lambda _: objects)
    device = Mock(slots=(), objects=(), tx_pdos=(), rx_pdos=(EsiPdo(0x1600, "Old Rx", 2, (), flags=1),))
    monkeypatch.setattr(app, "_matching_esi_device_with_exact", lambda _: (device, False))
    options = app.dispatch("pdo_options", {"position": 1})
    assert not options["exclusions_known"]
    assert options["rx"]["pdos"][0]["name"] == "Old Rx"
    assert [pdo["excludes"] for pdo in options["rx"]["pdos"]] == [[0x1601], [0x1600]]
    assert not options["rx"]["pdos"][0]["mandatory"]
    assert "不能同时" in failure(app, rx=[0x1600, 0x1601])["user_message"]
    assert not backend.events


def test_esi_name_and_type_come_from_the_first_entry_that_has_them(runtime, monkeypatch):
    app, backend = runtime
    monkeypatch.setattr(backend, "read_coe_dictionary", Mock(side_effect=RustCoeInfoUnavailable()))
    pdos = (EsiPdo(0x1600, "A", 2, (EsiEntry(0x6040, 0, 16, "", None),)),
            EsiPdo(0x1601, "B", 2, (EsiEntry(0x6040, 0, 16, "Control Word", "UINT"),)))
    device = Mock(slots=(), objects=(), tx_pdos=(EsiPdo(0x1A00, "C", 3, ()),), rx_pdos=pdos, coe_details=0)
    monkeypatch.setattr(app, "_matching_esi_device_with_exact", lambda _: (device, True))
    entry = app.dispatch("pdo_options", {"position": 1})["rx"]["pdos"][0]["entries"][0]
    assert (entry["index"], entry["name"], entry["data_type"]) == (0x6040, "Control Word", "UINT")


def test_op_assign_writes_only_changed_direction_and_refreshes_mapping(runtime):
    app, backend = runtime
    options = app.dispatch("pdo_options", {"position": 1})
    assert options["rx"]["max_count"] == 2 and not options["exclusions_known"]
    assert [e["data_type"] for e in options["rx"]["pdos"][1]["entries"]] == ["UINT", "DINT"]
    # Without an ESI, PDOs carrying the same variable are alternatives.
    assert [pdo["excludes"] for pdo in options["rx"]["pdos"]] == [[0x1601], [0x1600]]
    result = app.dispatch("pdo_assign", {k: v for k, v in PARAMS.items() if k != "tx"})
    timing = {"cycle_period_ms": 10, "sync": PARAMS["sync"]}
    assert backend.events == [
        ("state", 1, PREOP, timing), (0x1C12, 0, b"\x00"), (0x1C12, 1, b"\x01\x16"),
        (0x1C12, 0, b"\x01"), ("state", 1, OP, timing),
    ]
    assert result["slaves"][0].state == OP
    mapping = app.dispatch("pdo_mapping", {"position": 1})
    assert [e.index for e in mapping["rx"]] == [0x6040, 0x60FF]
    assert mapping["tx"][0].pdo_index == 0x1A00


@pytest.mark.parametrize("status", [0x1237, 0x07, 0x0F, None])
def test_drive_interlock_never_writes_or_changes_state(runtime, status):
    app, backend = runtime
    if status is None:
        del backend._sdo[0][0x6041, 0]
    else:
        backend._sdo[0][0x6041, 0] = status.to_bytes(2, "little")
    assert failure(app)["details"] == {"assignment_result": "unchanged", "blocked": "drive"}
    assert not backend.events


def test_expected_both_directions_must_match(runtime):
    app, backend = runtime
    error = failure(app, expected_tx=[])
    assert error["details"]["assignment_result"] == "unchanged"
    assert error["user_message"] == "PDO 分配已变化，请重新读取"
    assert not backend.events


def test_drive_read_session_loss_preserves_error(runtime, monkeypatch):
    app, backend = runtime
    read = backend.sdo_read_batch

    def interrupted(position, items):
        if items[0]["index"] == 0x6041:
            raise StaleMasterSession("从站列表已更新")
        return read(position, items)

    monkeypatch.setattr(backend, "sdo_read_batch", interrupted)
    error = failure(app)
    assert error["code"] == "SESSION_CHANGED"
    assert error["details"] == {"assignment_result": "unknown"}
    assert not backend.events


def test_sdo_abort_restores_both_directions(runtime):
    app, backend = runtime
    backend.reject = [(0x1C13, 1, RustSdoAbort(0x06010002, "只读"))]
    error = failure(app)
    assert error["details"]["assignment_result"] == "restored"
    assert "只读" in error["user_message"]
    assert app.slaves[0].state == OP
    options = app.dispatch("pdo_options", {"position": 1})
    assert options["rx"]["assigned"] == [0x1600] and options["tx"]["assigned"] == [0x1A00]


@pytest.mark.parametrize("retry_fails", [False, True])
def test_safeop_refusal_clears_al_error_before_restore(runtime, retry_fails):
    app, backend = runtime
    app.dispatch("request_state", {"position": 1, "state": SAFEOP})
    backend.events.clear()
    backend.fail_state = [SAFEOP] * (2 if retry_fails else 1)
    error = failure(app)
    assert error["details"]["assignment_result"] == "restored"
    assert "0x001D" in error["user_message"]
    assert ("未能回到 SAFEOP" in error["user_message"]) == retry_fails
    assert [e[2] for e in backend.events if e[0] == "state"] == [PREOP, SAFEOP, PREOP, SAFEOP]
    assert app.slaves[0].state == (PREOP if retry_fails else SAFEOP)
    assert app.dispatch("pdo_options", {"position": 1})["rx"]["assigned"] == [0x1600]


def test_restore_failure_does_not_reenter_op(runtime):
    app, backend = runtime
    backend.reject = [(0x1C12, 1, RustSdoAbort(1, "写入被拒绝")), (0x1C12, 0, RuntimeError())]
    error = failure(app)
    assert error["details"]["assignment_result"] == error["operation_result"] == "unknown"
    assert "写入被拒绝" in error["user_message"]
    assert app.slaves[0].state == PREOP and backend.events[-1] == (0x1C12, 0, b"\x00")


@pytest.mark.parametrize("fault", [RustNotSent, PassiveMediaDisconnected])
def test_transport_loss_stops_even_mid_write(runtime, fault):
    app, backend = runtime
    backend.reject = [(0x1C12, 1, fault("断开"))]
    error = failure(app)
    assert error["details"]["assignment_result"] == error["operation_result"] == "unknown"
    assert len(backend.events) == 3 and app.slaves[0].state == PREOP
