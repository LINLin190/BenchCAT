from concurrent.futures import ThreadPoolExecutor

import pytest

from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.bridge import BridgeRuntime
from ethercat_debug_tool.esi import EsiParser
from ethercat_debug_tool.models import OperationProgress


# Record telemetry without creating a transport or touching physical devices.
class ProgressWriter:
    def __init__(self):
        self.events = []

    def event(self, kind, payload, session_id=None):
        self.events.append((kind, payload, session_id))


# Every case owns a short-lived mock runtime and its local audit output.
@pytest.fixture
def runtime(tmp_path):
    value = BridgeRuntime(ProgressWriter(), backend_factory=MockBackend, audit_path=tmp_path / "audit.jsonl")
    try:
        yield value
    finally:
        value.shutdown()


# A burst of word updates preserves both stage boundaries and the final count.
def test_progress_coalesces_word_bursts_and_keeps_boundaries(runtime, monkeypatch):
    clock = [100.0]
    monkeypatch.setattr("ethercat_debug_tool.bridge.time.monotonic", lambda: clock[0])
    runtime._progress(OperationProgress("eeprom-flash", "write-verify", 0, 32768))
    for completed in range(1, 32768):
        runtime._progress(OperationProgress("eeprom-flash", "write-verify", completed, 32768))
    clock[0] += 0.11
    runtime._progress(OperationProgress("eeprom-flash", "write-verify", 32767, 32768))
    runtime._progress(OperationProgress("eeprom-flash", "write-verify", 32768, 32768))
    runtime._progress(OperationProgress("eeprom-flash", "full-verify", 128, 65536))
    events = [payload for kind, payload, _ in runtime.writer.events if kind == "progress"]
    assert [(item.stage, item.completed) for item in events] == [
        ("write-verify", 0), ("write-verify", 32767),
        ("write-verify", 32768), ("full-verify", 128),
    ]
    runtime._active_hardware_session = 99
    runtime._progress(OperationProgress("eeprom-flash", "full-verify", 256, 65536))
    assert runtime.writer.events[-1][2] == 99
    runtime._progress(OperationProgress("eeprom-read", "read", 128, 2048))
    assert runtime.writer.events[-1][1].operation == "eeprom-read"


# Unchanged XML, including failures, is parsed once across concurrent listings.
def test_library_reuses_parse_results_and_refreshes_errors(runtime, tmp_path, monkeypatch):
    source = tmp_path / "broken.xml"
    source.write_text("<broken>", encoding="utf-8")
    original = EsiParser.parse
    calls = []

    def counted(parser, path):
        calls.append(path)
        return original(parser, path)

    monkeypatch.setattr(EsiParser, "parse", counted)
    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(lambda _: runtime.dispatch("esi_library_list", {"directory": str(tmp_path)}), range(2)))
    assert len(calls) == 1
    assert results[0] == results[1] and len(results[0]["errors"]) == 1
    runtime.dispatch("esi_library_list", {"directory": str(tmp_path), "refresh": True})
    assert len(calls) == 2


# Cached list metadata never becomes a frozen programming target.
def test_library_detects_edits_deletions_and_loads_fresh_bin(runtime, tmp_path):
    source = tmp_path / "source.bin"
    source.write_bytes(b"\x01\x02")
    first = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})["entries"][0]
    assert first["icon"] == ""
    source.write_bytes(b"\x03\x04\x05")
    second = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})["entries"][0]
    assert second["byte_size"] == 3 and second["sha256"] != first["sha256"]
    source.write_bytes(b"\x06\x07")
    target = runtime.dispatch("eeprom_bin_load", {"path": str(source)})
    assert runtime.dispatch("eeprom_target_data", {"target_id": target["target_id"]})["data"] == b"\x06\x07"
    source.unlink()
    assert runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})["entries"] == []
    assert source not in runtime._library_cache


# Explicit ConfigData saves invalidate list metadata independently of timestamps.
def test_config_save_invalidates_library_cache(runtime, tmp_path):
    source = tmp_path / "source.xml"
    source.write_text(
        '<EtherCATInfo><Vendor><Id>2</Id></Vendor><Descriptions><Devices>'
        '<Device><Type ProductCode="1" RevisionNo="1">Device</Type>'
        '<Eeprom><ByteSize>2048</ByteSize><ConfigData>050E</ConfigData></Eeprom>'
        '</Device></Devices></Descriptions></EtherCATInfo>', encoding="utf-8",
    )
    runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})
    assert source in runtime._library_cache
    loaded = runtime.dispatch("esi_load", {"path": str(source)})
    from ethercat_debug_tool.bridge import _json_value
    assert _json_value(loaded)["devices"][0]["icon"] == ""
    runtime.dispatch("esi_config_save", {"document_id": loaded["document_id"], "ordinal": 0, "config_data": "80 0E"})
    assert source not in runtime._library_cache
    refreshed = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})
    assert refreshed["entries"][0]["config_data"] == b"\x80\x0e"


# Metadata cache eviction bounds memory while listings still include every file.
def test_library_cache_is_bounded(runtime, tmp_path, monkeypatch):
    monkeypatch.setattr("ethercat_debug_tool.bridge.MAX_STORED_LIBRARY_SOURCES", 2)
    for index in range(4):
        (tmp_path / f"{index}.bin").write_bytes(bytes([index]))
    result = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})
    assert len(result["entries"]) == 4
    assert len(runtime._library_cache) == 2


def test_library_index_reuses_xml_across_restarts_but_selection_is_fresh(tmp_path, monkeypatch):
    source = tmp_path / "source.xml"
    source.write_text(
        '<EtherCATInfo><Vendor><Id>2</Id></Vendor><Descriptions><Devices>'
        '<Device><Type ProductCode="1" RevisionNo="1">Device</Type>'
        '<Eeprom><ByteSize>2048</ByteSize><ConfigData>050E</ConfigData></Eeprom>'
        '</Device></Devices></Descriptions></EtherCATInfo>', encoding="utf-8",
    )
    index = tmp_path / "cache" / "index.json"
    original = EsiParser.parse
    calls = []

    def counted(parser, path):
        calls.append(path)
        return original(parser, path)

    monkeypatch.setattr(EsiParser, "parse", counted)
    for launch in range(2):
        runtime = BridgeRuntime(ProgressWriter(), backend_factory=MockBackend, library_index_path=index)
        try:
            result = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})
            assert result["entries"][0]["config_data"] == b"\x05\x0e"
            assert len(calls) == 1
            if launch == 1:
                source.write_text(source.read_text(encoding="utf-8").replace("050E", "800E"), encoding="utf-8")
                loaded = runtime.dispatch("esi_load", {"path": str(source)})
                assert loaded["devices"][0].config_data == b"\x80\x0e"
                assert len(calls) == 2
                result = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})
                assert result["entries"][0]["config_data"] == b"\x80\x0e"
                assert len(calls) == 3
                runtime.dispatch("esi_library_list", {"directory": str(tmp_path), "refresh": True})
                assert len(calls) == 4
        finally:
            runtime.shutdown()


def test_library_index_prunes_deleted_files_and_ignores_corrupt_cache(tmp_path):
    import json

    index = tmp_path / "cache" / "index.json"
    source = tmp_path / "source.bin"
    source.write_bytes(b"\x01\x02")
    for launch in range(3):
        runtime = BridgeRuntime(ProgressWriter(), backend_factory=MockBackend, library_index_path=index)
        try:
            result = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})
            assert len(result["entries"]) == (0 if launch == 1 else 1)
            persisted = json.loads(index.read_text(encoding="utf-8"))
            assert len(persisted["sources"]) == (0 if launch == 1 else 1)
        finally:
            runtime.shutdown()
        if launch == 0:
            source.unlink()
        elif launch == 1:
            index.write_text("{corrupted", encoding="utf-8")
            source.write_bytes(b"\x03\x04")


def test_library_icon_cache_and_old_entries(tmp_path, monkeypatch):
    import json

    from ethercat_debug_tool.bridge import _json_value

    source = tmp_path / "source.xml"
    source.write_text(
        '<EtherCATInfo><Vendor><Id>2</Id><ImageData16x14>FFFF</ImageData16x14></Vendor>'
        '<Descriptions><Devices><Device><Type ProductCode="1" RevisionNo="1">Device</Type>'
        '<ImageData16x14>424D</ImageData16x14>'
        '<Eeprom><ByteSize>2048</ByteSize><ConfigData>050E</ConfigData></Eeprom>'
        '</Device></Devices></Descriptions></EtherCATInfo>', encoding="utf-8",
    )
    index = tmp_path / "cache" / "index.json"
    original = EsiParser.parse
    calls = []

    def counted(parser, path):
        calls.append(path)
        return original(parser, path)

    monkeypatch.setattr(EsiParser, "parse", counted)
    for launch in range(3):
        runtime = BridgeRuntime(ProgressWriter(), backend_factory=MockBackend, library_index_path=index)
        try:
            entry = runtime.dispatch("esi_library_list", {"directory": str(tmp_path)})["entries"][0]
            assert entry["icon"] == "Qk0="
            assert len(calls) == (1 if launch < 2 else 2)
            if launch == 0:
                loaded = runtime.dispatch("esi_load", {"path": str(source)})
                assert _json_value(loaded)["devices"][0]["icon"] == "Qk0="
                calls.clear()
                calls.append(source)
        finally:
            runtime.shutdown()
        if launch == 1:
            cache = json.loads(index.read_text(encoding="utf-8"))
            assert cache["sources"][str(source)]["entries"][0].pop("icon") == "Qk0="
            index.write_text(json.dumps(cache), encoding="utf-8")
