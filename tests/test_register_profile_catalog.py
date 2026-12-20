import threading
import time

import pytest

from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.esc_profiles.profiles import ProfileRegistry
from ethercat_debug_tool.models import RegisterRead


def test_each_profile_has_its_investigated_register_set_and_domestic_isomorphic() -> None:
    registry = ProfileRegistry()
    expected_counts = {"ET1100": 2298, "LAN9252": 1276, "LAN9253": 2384}
    for chip, expected in expected_counts.items():
        assert len(registry.catalog(chip)) == expected

    for domestic, original in (("E101", "ET1100"), ("E252", "LAN9252"), ("E253", "LAN9253")):
        clone = registry.catalog(domestic)
        source = registry.catalog(original)
        assert len(clone) == len(source)
        assert [(item["address_space"], item["address_text"], item["name"]) for item in clone] == [
            (item["address_space"], item["address_text"], item["name"]) for item in source
        ]
        assert all(item["profile"] == domestic for item in clone)


def test_domestic_profiles_use_the_same_resource_limits_as_their_original_profiles() -> None:
    registry = ProfileRegistry()
    for domestic, original in (("E101", "ET1100"), ("E252", "LAN9252"), ("E253", "LAN9253")):
        assert registry.get(domestic).pram_start == registry.get(original).pram_start
        assert registry.get(domestic).pram_end == registry.get(original).pram_end
        assert registry.get(domestic).fixed_fmmu_count == registry.get(original).fixed_fmmu_count
        assert registry.get(domestic).fixed_sm_count == registry.get(original).fixed_sm_count


def test_f28p65_ip_core_catalog() -> None:
    from ethercat_debug_tool.services.manual_service import manual_references

    catalog = ProfileRegistry().catalog("F28P65")
    core = {item["address"]: item for item in catalog if item["address_space"] == "esc_core"}
    assert {item["source_chip"] for item in catalog} == {"F28P65"}
    assert {item["channel_index"] for item in core.values() if item.get("channel_kind") == "FMMU"} == set(range(8))
    assert {item["channel_index"] for item in core.values() if item.get("channel_kind") == "SyncManager"} == set(range(8))
    assert not core.keys() & {0x304, 0x306, 0x30A, 0x30B, 0x312, 0x313, 0x908, 0x90C, 0xF00, 0x1000}
    for address in (0x07, 0x100, 0x110, 0x141):
        assert not any(label in field["name"] for field in core[address]["fields"]
                       for label in ("port 2", "port 3", "端口 2", "端口 3"))
    assert core[0x140]["fields"][0]["enum_values"] == [{"value": "0x08", "meaning": "16 位异步微控制器接口（ASYNC16）"}]
    assert [core[a]["reset_value"] for a in (0, 6, 7, 8, 0x150, 0x151, 0x982)] == [
        "0x91", "0x10", "0x0F", "0x01CC", "0x00", "0x66", "0x000A"]
    assert core[0x910]["width"] == 8 and core[0x984]["access"] == "RO"
    assert core[0xE00]["name"] == "Product ID" and core[0xE08]["name"] == "Vendor ID"
    for address in (0xE00, 0xE08):
        assert core[address]["width"] == 8 and core[address]["access"] == "RO"
        assert [ref["pdf_page"] for ref in manual_references(core[address])] == [138]
    assert core[0xF10]["width"] == core[0xF18]["width"] == 4
    ram = [item for item in catalog if item["address_space"] == "process_ram"]
    assert [item["address"] for item in ram] == list(range(0x1000, 0x5000, 4))
    assert all(item["requires_manual_read"] for item in ram)


def test_same_address_has_profile_scoped_meaning() -> None:
    registry = ProfileRegistry()
    et1100 = registry.find("ET1100", "esc_core", 0x0E00)
    lan9252 = registry.find("LAN9252", "esc_core", 0x0E00)
    lan9253 = registry.find("LAN9253", "esc_core", 0x0E00)
    assert et1100 and lan9252 and lan9253
    assert et1100["name"] == "Power-on values ET1100"
    assert lan9252["name"] == lan9253["name"] == "Product Id Register"
    assert et1100["width"] == 2 and lan9252["width"] == lan9253["width"] == 8
    assert len({et1100["definition_id"], lan9252["definition_id"], lan9253["definition_id"]}) == 3


# Reserved field bits do not turn a formally named PDI Error Code register into a reserved address.
@pytest.mark.parametrize("profile,width", [("ET1100", 2), ("E101", 2), ("LAN9252", 1), ("E252", 1), ("LAN9253", 1), ("E253", 1)])
def test_pdi_error_code_preserves_chip_width_and_register_identity(profile, width):
    registry = ProfileRegistry()
    code = registry.find(profile, "esc_core", 0x030E)
    assert code and code["width"] == width and not code["is_reserved"]
    assert code["direct_read_allowed"] and not code["direct_write_allowed"]
    assert code["access"] == "RO" and code["automatic_read_allowed"]
    assert registry.find(profile, "esc_core", 0x060D)["is_reserved"]


@pytest.mark.parametrize("profile,width", [("ET1100", 16), ("E101", 16), ("LAN9252", 64), ("E252", 64), ("LAN9253", 64), ("E253", 64)])
def test_hardware_fields_cover_each_bit_once(profile, width):
    definition = ProfileRegistry().find(profile, "esc_core", 0x0E00)
    covered = set()
    for field in definition["bit_fields"]:
        bits = set(range(field["shift"], field["shift"] + field["bits"]))
        assert not covered.intersection(bits)
        covered.update(bits)
    assert covered == set(range(width))
    assert definition["direct_read_allowed"] and not definition["direct_write_allowed"]
    assert all(field["ecat_access"] == "RO" for field in definition["fields"])


def test_local_lan925x_registers_are_documented_but_not_master_accessible() -> None:
    registry = ProfileRegistry()
    local = next(item for item in registry.catalog("LAN9252") if item["address_space"] == "lan925x_system_csr")
    assert local["master_access_allowed"] is False
    assert local["direct_read_allowed"] is False
    assert local["direct_write_allowed"] is False


# Conditional tables must never decode overlapping mode-specific meanings together.
@pytest.mark.parametrize("chip", ["ET1100", "LAN9252", "LAN9253", "F28P65"])
def test_register_fields_have_non_overlapping_ranges_in_each_variant(chip: str) -> None:
    for definition in ProfileRegistry().catalog(chip):
        groups = [definition["fields"], *(variant["fields"] for variant in definition["field_variants"])]
        for fields in groups:
            covered: set[int] = set()
            for field in fields:
                bounds = [int(value) for value in field["bits"].split(":")]
                bits = set(range(min(bounds), max(bounds) + 1))
                assert not covered.intersection(bits), definition["definition_id"]
                assert max(bits) < definition["width_bits"], definition["definition_id"]
                covered.update(bits)
                assert field.get("reset_value") not in {"RO", "RW", "R/WC"}


# Write-any-clear counters and read acknowledgement registers have distinct semantics.
@pytest.mark.parametrize("chip", ["ET1100", "LAN9252", "LAN9253"])
def test_documented_counter_and_status_read_semantics(chip: str) -> None:
    registry = ProfileRegistry()
    counter = registry.find(chip, "esc_core", 0x0300)
    assert counter["access"] == "WAC"
    assert counter["automatic_read_allowed"]
    for address in (0x0110, 0x0130):
        status = registry.find(chip, "esc_core", address)
        assert status["width"] == 2 and status["read_side_effects"]
        assert status["automatic_read_allowed"] and not status["requires_manual_read"]
    watchdog = registry.find(chip, "esc_core", 0x0440)
    assert watchdog["requires_manual_read"] and not watchdog["automatic_read_allowed"]
    assert watchdog["read_side_effects"]
    assert registry.find(chip, "esc_core", 0x0210)["automatic_read_allowed"]


def test_generic_catalog_keeps_the_common_master_accessible_registers_visible() -> None:
    catalog = ProfileRegistry().catalog("Generic ESC")
    assert len(catalog) > 0
    assert all(item["address_space"] == "esc_core" for item in catalog)
    assert any(item["address"] == 0x0120 for item in catalog)


def test_bridge_can_use_a_manually_selected_register_profile() -> None:
    from ethercat_debug_tool.bridge import BridgeRuntime

    class Writer:
        def event(self, *_args: object) -> None:
            pass

    runtime = BridgeRuntime(Writer(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        catalog = runtime.dispatch("register_catalog", {"position": 1, "profile": "LAN9252"})
        product_id = next(item for item in catalog if item["address_space"] == "esc_core" and item["address"] == 0x0E00)
        assert len(catalog) == 1276
        assert product_id["name"] == "Product Id Register"
        assert "fields" not in product_id
        detail = runtime.dispatch(
            "register_definition",
            {"position": 1, "profile": "LAN9252", "definition_id": product_id["definition_id"]},
        )
        assert detail["fields"]
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("profile", ["ET1100", "LAN9252", "LAN9253"])
def test_offline_register_catalog_and_definition_use_selected_profile(profile):
    from ethercat_debug_tool.bridge import BridgeRuntime

    class Writer:
        def event(self, *_args: object) -> None:
            pass

    runtime = BridgeRuntime(Writer(), backend_factory=MockBackend)
    try:
        catalog = runtime.dispatch("register_catalog", {"profile": profile, "catalog_version": ""})
        assert catalog["catalog"] == runtime.profiles.catalog_summary(profile)
        assert catalog["catalog_version"] == runtime.profiles.catalog_version(profile)
        definition = next(item for item in catalog["catalog"] if item["address"] == 0x0E00 and item["address_space"] == "esc_core")
        detail = runtime.dispatch("register_definition", {"profile": profile, "definition_id": definition["definition_id"]})
        assert detail["profile"] == profile and detail["fields"] and detail["manuals"]
    finally:
        runtime.shutdown()


def test_lan_catalogs_do_not_wait_for_hardware_command_lock() -> None:
    from ethercat_debug_tool.bridge import BridgeRuntime

    class Writer:
        def event(self, *_args: object) -> None:
            pass

    runtime = BridgeRuntime(Writer(), backend_factory=MockBackend)
    lock_acquired = threading.Event()
    release = threading.Event()

    def hold_hardware_command_lock() -> None:
        with runtime._command_lock:
            lock_acquired.set()
            release.wait(1)

    holder = threading.Thread(target=hold_hardware_command_lock)
    holder.start()
    try:
        assert lock_acquired.wait(0.5)
        started = time.perf_counter()
        lan9252 = runtime.dispatch("register_catalog", {"position": 1, "profile": "LAN9252"})
        lan9253 = runtime.dispatch("register_catalog", {"position": 1, "profile": "LAN9253"})
        assert time.perf_counter() - started < 0.5
        assert len(lan9252) == 1276
        assert len(lan9253) == 2384
    finally:
        release.set()
        holder.join(timeout=1)
        runtime.shutdown()


def test_known_local_register_write_is_rejected_before_backend_access() -> None:
    from ethercat_debug_tool.bridge import BridgeRuntime

    class Writer:
        def event(self, *_args: object) -> None:
            pass

    runtime = BridgeRuntime(Writer(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        definition = next(
            item
            for item in ProfileRegistry().catalog("E252")
            if item["address_space"] == "lan925x_system_csr"
        )
        with pytest.raises(PermissionError, match="local to the PDI/HBI/PHY"):
            runtime.dispatch(
                "register_prepare_write",
                {
                    "position": 2,
                    "address": definition["address"],
                    "data": "00 00 00 00",
                    "semantics": "RW",
                    "known_register": True,
                    "definition_id": definition["definition_id"],
                },
            )
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("chip", ["ET1100", "E101", "LAN9252", "E252", "LAN9253", "E253"])
def test_documented_master_writes_are_available_in_all_channels_and_ram(chip: str) -> None:
    registry = ProfileRegistry()
    for definition in registry.catalog(chip):
        if (definition["address_space"] in {"esc_core", "user_ram", "process_ram"}
                and definition["master_access_allowed"] and not definition["is_reserved"]
                and "W" in definition["master_access"]):
            assert definition["direct_write_allowed"], definition["definition_id"]
    control = registry.find(chip, "esc_core", 0x0120)
    assert control["access"] == "DIRECT"
    time = registry.find(chip, "esc_core", 0x0910)
    assert time["direct_write_allowed"] and time["access"] == "DIRECT"
    assert [(field["bits"], field["ecat_access"]) for field in time["fields"]][0] == ("63:32", "RO")
    assert "W" in time["fields"][1]["ecat_access"]


@pytest.mark.parametrize("chip", ["LAN9252", "LAN9253"])
def test_phy_status_clear_flags_keep_write_any_semantics(chip: str) -> None:
    registry = ProfileRegistry()
    for address in range(0x0518, 0x051B):
        definition = registry.find(chip, "esc_core", address)
        assert definition["direct_write_allowed"] and definition["access"] == "DIRECT"
        flags = [field for field in definition["fields"] if field["bits"] in {"5", "3"}]
        assert all(field["ecat_access"] == "WAC" for field in flags)
    assert not registry.find(chip, "esc_core", 0x051B)["direct_write_allowed"]


def test_bridge_writes_conditional_registers_and_ram_without_pre_read(monkeypatch) -> None:
    from ethercat_debug_tool.bridge import BridgeRuntime

    class Writer:
        def event(self, *_args: object) -> None:
            pass

    runtime = BridgeRuntime(Writer(), backend_factory=MockBackend)
    try:
        runtime.dispatch("auto_scan", {"preferred_adapter": "demo0"})
        backend = runtime.worker._backend
        monkeypatch.setattr(backend, "register_read", lambda *_: pytest.fail("Direct writes must not pre-read"))
        monkeypatch.setattr(backend, "register_read_many", lambda position, requests, timeout: [
            RegisterRead(position, address, bytes(size), 1, 0, 0) for address, size in requests
        ])
        for space, address in (("esc_core", 0x0120), ("esc_core", 0x0910), ("esc_core", 0x0814),
                               ("user_ram", 0x0F80), ("process_ram", 0x1004)):
            definition = runtime.profiles.find("LAN9253", space, address)
            calls = []
            monkeypatch.setattr(backend, "register_write_raw", lambda *args, calls=calls: calls.append(args) or 1)
            prepared = runtime.dispatch("register_prepare_write", {
                "position": 2, "profile": "LAN9253", "definition_id": definition["definition_id"],
                "known_register": True, "address": address, "size": definition["width"],
                "data": "12" * definition["width"], "semantics": definition["access"],
            })
            assert calls == []
            result = runtime.dispatch("register_execute_write", {"plan_id": prepared["plan_id"]})
            assert calls == [(2, address, bytes.fromhex("12" * definition["width"]), 2000)]
            assert result.verified is None and result.fpwr_wkc == 1
    finally:
        runtime.shutdown()
