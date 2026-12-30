from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import pytest

from ethercat_debug_tool.backends.base import CommunicationError
from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.backends.rust_bus import RustCoeInfoUnavailable, RustCoeUnsupported
from ethercat_debug_tool.bridge import (
    BridgeRuntime,
    _enrich_pdo_entries,
    _json_value,
)
from ethercat_debug_tool.esi import EsiObjectEntry
from ethercat_debug_tool.esi.coe_dictionary import coe_data_type_name
from ethercat_debug_tool.esi.parser import EsiParser
from ethercat_debug_tool.models import (
    EtherCatState,
    PdoDirection,
    PdoEntry,
    SlaveIdentity,
    SlaveInfo,
)

MINIMAL_ESI_XML = """<?xml version="1.0" encoding="utf-8"?>
<EtherCATInfo>
  <Vendor>
    <Id>#x00000009</Id>
    <Name>TestVendor</Name>
  </Vendor>
  <Descriptions>
    <Devices>
      <Device>
        <Type ProductCode="#x00001001" RevisionNo="#x00010000">DevRev1</Type>
        <Name>Device Rev1</Name>
        <Eeprom>
          <ByteSize>2048</ByteSize>
          <ConfigData>0506034464000000</ConfigData>
        </Eeprom>
        <RxPdo>
          <Index>#x1600</Index>
          <Name>RxPDO-Rev1</Name>
          <Entry>
            <Index>#x7000</Index>
            <SubIndex>1</SubIndex>
            <BitLen>16</BitLen>
            <Name>OldCommand</Name>
            <DataType>UINT</DataType>
          </Entry>
        </RxPdo>
        <TxPdo>
          <Index>#x1A00</Index>
          <Name>TxPDO-Rev1</Name>
          <Entry>
            <Index>#x6000</Index>
            <SubIndex>1</SubIndex>
            <BitLen>16</BitLen>
            <Name>OldStatus</Name>
            <DataType>UINT</DataType>
          </Entry>
        </TxPdo>
      </Device>
      <Device>
        <Type ProductCode="#x00001001" RevisionNo="#x00020000">DevRev2</Type>
        <Name>Device Rev2</Name>
        <Eeprom>
          <ByteSize>2048</ByteSize>
          <ConfigData>0506034464000000</ConfigData>
        </Eeprom>
        <RxPdo>
          <Index>#x1600</Index>
          <Name>RxPDO-Map</Name>
          <Entry>
            <Index>#x7000</Index>
            <SubIndex>1</SubIndex>
            <BitLen>16</BitLen>
            <Name>Controlword</Name>
            <DataType>UINT</DataType>
          </Entry>
        </RxPdo>
        <RxPdo>
          <Index>#x1601</Index>
          <Name>RxPDO-Aux</Name>
          <Entry>
            <Index>#x7010</Index>
            <SubIndex>2</SubIndex>
            <BitLen>32</BitLen>
            <Name>TargetPosition</Name>
            <DataType>DINT</DataType>
          </Entry>
        </RxPdo>
        <TxPdo>
          <Index>#x1A00</Index>
          <Name>TxPDO-Map</Name>
          <Entry>
            <Index>#x6000</Index>
            <SubIndex>1</SubIndex>
            <BitLen>16</BitLen>
            <Name>Statusword</Name>
            <DataType>UINT</DataType>
          </Entry>
          <Entry>
            <Index>#x0</Index>
            <SubIndex>0</SubIndex>
            <BitLen>8</BitLen>
            <Name>ShouldIgnoreGap</Name>
            <DataType>USINT</DataType>
          </Entry>
        </TxPdo>
      </Device>
    </Devices>
  </Descriptions>
</EtherCATInfo>
"""


class RecordingWriter:
    def event(self, kind: str, payload: Any, session_id: int | None = None) -> None:
        pass

    def send(self, message: dict[str, Any]) -> None:
        _json_value(message)


class FakePdoBackend:
    def __init__(self, slaves: list[SlaveInfo], rx: list[PdoEntry], tx: list[PdoEntry]) -> None:
        self.connected = False
        self._slaves = slaves
        self._rx = rx
        self._tx = tx

    def connect(self, adapter: str) -> None:
        self.connected = True

    def disconnect(self) -> None:
        self.connected = False

    def scan(self, on_discovered: Any = None) -> list[SlaveInfo]:
        return list(self._slaves)

    def read_pdo_mapping(self, position: int, direction: PdoDirection) -> list[PdoEntry]:
        return list(self._rx if direction is PdoDirection.RX else self._tx)


def _slave(
    *,
    vendor_id: int = 0x00000009,
    product_code: int = 0x00001001,
    revision: int = 0x00020000,
    identity_valid: bool | None = True,
) -> SlaveInfo:
    return SlaveInfo(
        position=1,
        name="TestSlave",
        identity=SlaveIdentity(vendor_id, product_code, revision),
        state=EtherCatState.PRE_OP,
        al_status=0,
        input_size=4,
        output_size=6,
        identity_valid=identity_valid,
    )


def _runtime(
    tmp_path: Path,
    slave: SlaveInfo,
    rx: list[PdoEntry],
    tx: list[PdoEntry],
) -> BridgeRuntime:
    runtime = BridgeRuntime(
        RecordingWriter(),
        backend_factory=lambda: FakePdoBackend([slave], rx, tx),
        audit_path=tmp_path / "audit.jsonl",
        library_index_path=tmp_path / "library-index.json",
    )
    runtime.dispatch("connect", {"adapter": "mock0"})
    runtime.dispatch("scan", {})
    return runtime


def test_pdo_mapping_enriches_names_types_and_pdo_name_with_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lib_dir = tmp_path / "esi"
    lib_dir.mkdir()
    (lib_dir / "device.xml").write_text(MINIMAL_ESI_XML, encoding="utf-8")
    monkeypatch.setenv("BENCHCAT_ESI_LIBRARY", str(lib_dir))

    rx = [
        # Exact (pdo_index, index, subindex) match
        PdoEntry(PdoDirection.RX, 0x1600, 0x7000, 1, 16, 0),
        # Fallback match by (index, subindex) across same-direction PDOs (0x1600 -> defined in 0x1601)
        PdoEntry(PdoDirection.RX, 0x1600, 0x7010, 2, 32, 16),
    ]
    tx = [
        PdoEntry(PdoDirection.TX, 0x1A00, 0x6000, 1, 16, 0),
        # Gap entry (index == 0) must not get name or data_type
        PdoEntry(PdoDirection.TX, 0x1A00, 0x0000, 0, 8, 16),
    ]
    runtime = _runtime(tmp_path, _slave(revision=0x00020000), rx, tx)
    try:
        parse_calls = 0
        original_parse = EsiParser.parse

        def counting_parse(self: EsiParser, path: str | Path):
            nonlocal parse_calls
            parse_calls += 1
            return original_parse(self, path)

        monkeypatch.setattr(EsiParser, "parse", counting_parse)

        result = runtime.dispatch("pdo_mapping", {"position": 1})
        assert [(e.name, e.data_type, e.pdo_name) for e in result["rx"]] == [
            ("Controlword", "UINT", "RxPDO-Map"),
            ("TargetPosition", "DINT", "RxPDO-Map"),
        ]
        assert [(e.name, e.data_type, e.pdo_name) for e in result["tx"]] == [
            ("Statusword", "UINT", "TxPDO-Map"),
            (None, None, "TxPDO-Map"),
        ]

        # Second call reuses both library cache and parsed ESI document cache.
        calls_after_first = parse_calls
        result2 = runtime.dispatch("pdo_mapping", {"position": 1})
        assert parse_calls == calls_after_first
        assert result2["rx"] == result["rx"]
        assert result2["tx"] == result["tx"]
    finally:
        runtime.shutdown()


def test_pdo_mapping_falls_back_to_first_vendor_product_when_revision_differs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lib_dir = tmp_path / "esi"
    lib_dir.mkdir()
    (lib_dir / "device.xml").write_text(MINIMAL_ESI_XML, encoding="utf-8")
    monkeypatch.setenv("BENCHCAT_ESI_LIBRARY", str(lib_dir))

    rx = [PdoEntry(PdoDirection.RX, 0x1600, 0x7000, 1, 16, 0)]
    tx = [PdoEntry(PdoDirection.TX, 0x1A00, 0x6000, 1, 16, 0)]
    runtime = _runtime(tmp_path, _slave(revision=0x99999999), rx, tx)
    try:
        result = runtime.dispatch("pdo_mapping", {"position": 1})
        assert result["rx"][0].name == "OldCommand"
        assert result["rx"][0].pdo_name == "RxPDO-Rev1"
        assert result["tx"][0].name == "OldStatus"
        assert result["tx"][0].pdo_name == "TxPDO-Rev1"
    finally:
        runtime.shutdown()


def test_coe_dictionary_uses_matching_esi_only_when_sdo_info_is_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    lib_dir = tmp_path / "esi"
    lib_dir.mkdir()
    devices = MINIMAL_ESI_XML.split("</Device>")
    for revision, name in enumerate(("Old label", "Exact label")):
        devices[revision] += f"""
          <Profile><Dictionary><Objects><Object><Index>#x2000</Index><Name>{name}</Name>
            <Type>UINT</Type><BitSize>16</BitSize><Flags><Access>ro</Access></Flags>
          </Object></Objects></Dictionary></Profile>"""
    (lib_dir / "device.xml").write_text("</Device>".join(devices), encoding="utf-8")
    monkeypatch.setenv("BENCHCAT_ESI_LIBRARY", str(lib_dir))

    failure = RustCoeInfoUnavailable("从站不支持 SDO 信息")

    def unavailable(_backend, _position):
        raise failure

    monkeypatch.setattr(FakePdoBackend, "read_coe_dictionary", unavailable, raising=False)
    runtime = _runtime(tmp_path, _slave(), [], [])
    try:
        result = runtime.dispatch("coe_dictionary", {"position": 1})
        assert result["source"] == "esi"
        assert result["objects"][0]["name"] == "Exact label"

        failure = RustCoeUnsupported("该从站不支持 CoE")
        with pytest.raises(RustCoeUnsupported, match="该从站不支持 CoE"):
            runtime.dispatch("coe_dictionary", {"position": 1})

        failure = CommunicationError("从站掉线")
        with pytest.raises(CommunicationError, match="从站掉线"):
            runtime.dispatch("coe_dictionary", {"position": 1})

        failure = RustCoeInfoUnavailable("从站不支持 SDO 信息")
        monkeypatch.setattr(runtime, "_matching_esi_device", lambda _position: None)
        with pytest.raises(CommunicationError, match="从站不支持 SDO 信息，且未找到匹配的 ESI 文件"):
            runtime.dispatch("coe_dictionary", {"position": 1})
    finally:
        runtime.shutdown()


def test_pdo_mapping_leaves_fields_empty_when_esi_missing_or_identity_invalid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    lib_dir = tmp_path / "esi"
    lib_dir.mkdir()
    (lib_dir / "device.xml").write_text(MINIMAL_ESI_XML, encoding="utf-8")
    monkeypatch.setenv("BENCHCAT_ESI_LIBRARY", str(lib_dir))

    rx = [PdoEntry(PdoDirection.RX, 0x1600, 0x7000, 1, 16, 0)]
    tx = [PdoEntry(PdoDirection.TX, 0x1A00, 0x6000, 1, 16, 0)]

    # 1. Unknown product_code -> no ESI match
    runtime = _runtime(tmp_path, _slave(product_code=0xDEADBEEF), rx, tx)
    try:
        with caplog.at_level(logging.INFO, logger="ethercat_debug_tool.bridge"):
            result = runtime.dispatch("pdo_mapping", {"position": 1})
        assert result["rx"][0].name is None
        assert result["rx"][0].data_type is None
        assert result["rx"][0].pdo_name is None
        assert any("No ESI match" in rec.message for rec in caplog.records)
    finally:
        runtime.shutdown()

    # 2. identity_valid is False -> skip enrichment
    caplog.clear()
    runtime = _runtime(tmp_path, _slave(identity_valid=False), rx, tx)
    try:
        with caplog.at_level(logging.INFO, logger="ethercat_debug_tool.bridge"):
            result = runtime.dispatch("pdo_mapping", {"position": 1})
        assert result["rx"][0].name is None
        assert result["tx"][0].name is None
        assert any("identity is invalid" in rec.message for rec in caplog.records)
    finally:
        runtime.shutdown()


def test_object_dictionary_names_entries_when_esi_has_no_matching_pdo() -> None:
    # Module-based ESI files define PDOs under slots, leaving the device PDO list empty.
    objects = (EsiObjectEntry(0x6041, 0, "Status Word", "UINT", 16, "ro"),)
    entries = [
        PdoEntry(PdoDirection.TX, 0x1A00, 0x6041, 0, 16, 0),
        PdoEntry(PdoDirection.TX, 0x1A00, 0, 0, 8, 16),
    ]
    status, gap = _enrich_pdo_entries(entries, (), objects)
    assert (status.name, status.data_type, status.pdo_name) == ("Status Word", "UINT", None)
    assert (gap.name, gap.data_type) == (None, None)


def test_coe_data_type_names_match_frontend_conventions() -> None:
    expected = {
        0x0001: "BOOL",
        0x0002: "SINT",
        0x0003: "INT",
        0x0004: "DINT",
        0x0005: "USINT",
        0x0006: "UINT",
        0x0007: "UDINT",
        0x0008: "REAL",
        0x0009: "STRING",
        0x000A: "OCTET_STRING",
        0x0010: "INT24",
        0x0011: "LREAL",
        0x0015: "LINT",
        0x0016: "UINT24",
        0x001B: "ULINT",
        0x0030: "BIT1",
        0x0031: "BIT2",
        0x0032: "BIT3",
        0x0033: "BIT4",
        0x0034: "BIT5",
        0x0035: "BIT6",
        0x0036: "BIT7",
        0x0037: "BIT8",
    }
    for code, name in expected.items():
        assert coe_data_type_name(code) == name
    assert coe_data_type_name(0x0000) is None
    assert coe_data_type_name(0x0800) is None


def test_pdo_mapping_priority_exact_esi_then_sdo_info_only_for_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    lib_dir = tmp_path / "esi"
    lib_dir.mkdir()
    (lib_dir / "device.xml").write_text(MINIMAL_ESI_XML, encoding="utf-8")
    monkeypatch.setenv("BENCHCAT_ESI_LIBRARY", str(lib_dir))

    sdo_info_calls: list[tuple[int, list[dict[str, int]], list[int]]] = []

    class SdoInfoBackend(FakePdoBackend):
        def read_coe_entry_descriptions(
            self, position: int, entries: list[dict[str, int]], objects: list[int] | None = None,
        ) -> dict[str, Any]:
            sdo_info_calls.append((position, list(entries), list(objects or ())))
            return {
                "entries": [
                    {"index": 0x6020, "subindex": 3, "name": "Limit 1", "data_type": 0x0031, "bit_length": 2, "access": 7},
                ],
                "objects": [
                    {"index": 0x1A02, "name": "AI TxPDO-Map"},
                ],
            }

        def sdo_read(self, position: int, index: int, subindex: int, size: int = 0) -> bytes:
            assert (position, index, subindex) == (1, 0x1000, 0)
            return (5001).to_bytes(4, "little")

    rx = [PdoEntry(PdoDirection.RX, 0x1600, 0x7000, 1, 16, 0)]
    tx = [
        PdoEntry(PdoDirection.TX, 0x1A00, 0x6000, 1, 16, 0),
        PdoEntry(PdoDirection.TX, 0x1A02, 0x6020, 3, 2, 16),
        PdoEntry(PdoDirection.TX, 0x1A02, 0x0000, 0, 6, 18),
    ]
    runtime = BridgeRuntime(
        RecordingWriter(),
        backend_factory=lambda: SdoInfoBackend([_slave(revision=0x00020000)], rx, tx),
        audit_path=tmp_path / "audit.jsonl",
        library_index_path=tmp_path / "library-index.json",
    )
    runtime.dispatch("connect", {"adapter": "mock0"})
    runtime.dispatch("scan", {})
    try:
        result = runtime.dispatch("pdo_mapping", {"position": 1})
        assert result["device_type"] == 5001
        assert [(e.name, e.data_type, e.pdo_name) for e in result["rx"]] == [
            ("Controlword", "UINT", "RxPDO-Map"),
        ]
        assert [(e.name, e.data_type, e.pdo_name) for e in result["tx"]] == [
            ("Statusword", "UINT", "TxPDO-Map"),
            ("Limit 1", "BIT2", "AI TxPDO-Map"),
            (None, None, "AI TxPDO-Map"),
        ]
        # Exact ESI entries (0x7000:1, 0x6000:1) and gap (0x0000:0) are NOT queried via SDO Info.
        assert sdo_info_calls == [(1, [{"index": 0x6020, "subindex": 3}], [0x1A02])]
    finally:
        runtime.shutdown()


def test_pdo_mapping_sdo_info_beats_revision_fallback_esi_and_fallback_fills_rest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    lib_dir = tmp_path / "esi"
    lib_dir.mkdir()
    (lib_dir / "device.xml").write_text(MINIMAL_ESI_XML, encoding="utf-8")
    monkeypatch.setenv("BENCHCAT_ESI_LIBRARY", str(lib_dir))

    class SdoInfoBackend(FakePdoBackend):
        def read_coe_entry_descriptions(
            self, position: int, entries: list[dict[str, int]], objects: list[int] | None = None,
        ) -> dict[str, Any]:
            # SDO Info supplies 0x6000:1 and 0x1A00 name, but omits 0x7000:1 and 0x1600.
            return {
                "entries": [
                    {"index": 0x6000, "subindex": 1, "name": "Switch 1", "data_type": 0x0001, "bit_length": 1, "access": 7},
                ],
                "objects": [
                    {"index": 0x1A00, "name": "DI TxPDO-Map"},
                ],
            }

        def sdo_read(self, position: int, index: int, subindex: int, size: int = 0) -> bytes:
            return (0x00020192).to_bytes(4, "little")

    rx = [PdoEntry(PdoDirection.RX, 0x1600, 0x7000, 1, 16, 0)]
    tx = [PdoEntry(PdoDirection.TX, 0x1A00, 0x6000, 1, 1, 0)]
    runtime = BridgeRuntime(
        RecordingWriter(),
        backend_factory=lambda: SdoInfoBackend([_slave(revision=0x99999999)], rx, tx),
        audit_path=tmp_path / "audit.jsonl",
        library_index_path=tmp_path / "library-index.json",
    )
    runtime.dispatch("connect", {"adapter": "mock0"})
    runtime.dispatch("scan", {})
    try:
        result = runtime.dispatch("pdo_mapping", {"position": 1})
        assert result["device_type"] == 0x00020192
        # SDO Info wins over revision-fallback ESI for both entry and pdo_name.
        assert [(e.name, e.data_type, e.pdo_name) for e in result["tx"]] == [
            ("Switch 1", "BOOL", "DI TxPDO-Map"),
        ]
        # Revision-fallback ESI still fills entries/PDO names that SDO Info did not return.
        assert [(e.name, e.data_type, e.pdo_name) for e in result["rx"]] == [
            ("OldCommand", "UINT", "RxPDO-Rev1"),
        ]
    finally:
        runtime.shutdown()


@pytest.mark.parametrize(
    "sdo_info_error,sdo_read_error",
    [
        (RustCoeInfoUnavailable("从站不支持 SDO 信息"), RustCoeUnsupported("该从站不支持 CoE")),
        (RustCoeUnsupported("该从站不支持 CoE"), CommunicationError("读取失败")),
        (CommunicationError("邮箱超时"), CommunicationError("SDO 中止")),
    ],
)
def test_pdo_mapping_tolerates_sdo_info_and_device_type_failures(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    sdo_info_error: Exception,
    sdo_read_error: Exception,
) -> None:
    empty_dir = tmp_path / "empty-esi"
    empty_dir.mkdir()
    monkeypatch.setenv("BENCHCAT_ESI_LIBRARY", str(empty_dir))

    class FailingCoeBackend(FakePdoBackend):
        def read_coe_entry_descriptions(
            self, position: int, entries: list[dict[str, int]], objects: list[int] | None = None,
        ) -> dict[str, Any]:
            raise sdo_info_error

        def sdo_read(self, position: int, index: int, subindex: int, size: int = 0) -> bytes:
            raise sdo_read_error

    tx = [PdoEntry(PdoDirection.TX, 0x1A00, 0x6000, 1, 1, 0)]
    runtime = BridgeRuntime(
        RecordingWriter(),
        backend_factory=lambda: FailingCoeBackend([_slave()], [], tx),
        audit_path=tmp_path / "audit.jsonl",
        library_index_path=tmp_path / "library-index.json",
    )
    runtime.dispatch("connect", {"adapter": "mock0"})
    runtime.dispatch("scan", {})
    try:
        result = runtime.dispatch("pdo_mapping", {"position": 1})
        assert result["device_type"] is None
        assert [(e.name, e.data_type, e.pdo_name) for e in result["tx"]] == [(None, None, None)]
    finally:
        runtime.shutdown()


def test_mock_backend_pdo_mapping_uses_frontend_type_names_and_device_type(tmp_path: Path) -> None:
    runtime = BridgeRuntime(
        RecordingWriter(),
        backend_factory=MockBackend,
        audit_path=tmp_path / "audit.jsonl",
        library_index_path=tmp_path / "library-index.json",
    )
    runtime.dispatch("connect", {"adapter": "demo0"})
    runtime.dispatch("scan", {})
    try:
        result = runtime.dispatch("pdo_mapping", {"position": 1})
        assert result["device_type"] == 0x00020192
        assert [(e.name, e.data_type, e.pdo_name) for e in result["rx"]] == [
            ("Controlword", "UINT", "RxPDO-Map"),
            ("Target position", "DINT", "RxPDO-Map"),
        ]
        assert [(e.name, e.data_type, e.pdo_name) for e in result["tx"]] == [
            ("Statusword", "UINT", "TxPDO-Map"),
            ("Position actual", "DINT", "TxPDO-Map"),
        ]
    finally:
        runtime.shutdown()
