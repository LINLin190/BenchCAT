from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import pytest

from ethercat_debug_tool.backends.base import CommunicationError
from ethercat_debug_tool.backends.rust_bus import RustCoeInfoUnavailable, RustCoeUnsupported
from ethercat_debug_tool.bridge import BridgeRuntime, _enrich_pdo_entries, _json_value
from ethercat_debug_tool.esi import EsiObjectEntry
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

    failure = RustCoeInfoUnavailable("从站不支持 SDO 信息服务")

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

        failure = RustCoeInfoUnavailable("从站不支持 SDO 信息服务")
        monkeypatch.setattr(runtime, "_matching_esi_device", lambda _position: None)
        with pytest.raises(CommunicationError, match="从站不支持 SDO 信息服务，且未找到匹配的 ESI 文件"):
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
