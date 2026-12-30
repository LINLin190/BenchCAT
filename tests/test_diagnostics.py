import json
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock
from zipfile import ZipFile

import pytest

from ethercat_debug_tool.backends.mock import MockBackend
from ethercat_debug_tool.bridge import BridgeRuntime
from ethercat_debug_tool.infrastructure import diagnostics
from ethercat_debug_tool.infrastructure.npcap import NpcapStatus


def test_local_diagnostics(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    runtime = BridgeRuntime(Mock(), backend_factory=MockBackend)
    monkeypatch.setattr(runtime, "_submit", lambda *a, **kw: pytest.fail("bus request"))
    monkeypatch.setattr(diagnostics, "detect_npcap", lambda: NpcapStatus(True, True, (1, 88)))
    monkeypatch.setattr(diagnostics, "datetime", Mock(now=lambda: datetime(2026, 12, 30, 11, 12, 13)))
    try:
        for command in ("diagnostic_environment", "diagnostic_export"):
            assert runtime.registry.require(command).lane == "metadata"
        environment = runtime.dispatch("diagnostic_environment", {})
        assert environment["npcap"] == "1.88"
        if diagnostics.sys.platform == "win32":
            assert environment["windows"].endswith(str(diagnostics.sys.getwindowsversion().build))
        params = {"directory": str(tmp_path), "summary": "中文摘要\n未连接\n",
                  "detail": {"environment": environment, "connected": False}, "other": "private-value"}
        first = Path(runtime.dispatch("diagnostic_export", params)["path"])
        next_path = Path(runtime.dispatch("diagnostic_export", {**params, "summary": "另一份"})["path"])
        assert first.name == "BenchCAT-诊断信息-20261230-111213.zip"
        assert next_path.name == "BenchCAT-诊断信息-20261230-111213-1.zip"
        with ZipFile(first) as archive:
            assert archive.namelist() == ["摘要.txt", "明细.json"]
            assert archive.read("摘要.txt").decode() == params["summary"]
            assert json.loads(archive.read("明细.json").decode()) == params["detail"]
            assert not archive.comment
            assert all(not item.comment and not item.extra for item in archive.infolist())
            assert str(tmp_path).encode() not in first.read_bytes()
        with pytest.raises(FileNotFoundError):
            runtime.dispatch("diagnostic_export", {**params, "directory": str(tmp_path / "missing")})
    finally:
        runtime.shutdown()
