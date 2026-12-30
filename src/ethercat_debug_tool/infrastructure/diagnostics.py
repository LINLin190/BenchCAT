from __future__ import annotations

import itertools
import json
import sys
from datetime import datetime
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from .npcap import detect_npcap


def diagnostic_environment() -> dict[str, str | None]:
    windows = sys.getwindowsversion() if sys.platform == "win32" else None
    npcap = detect_npcap()
    return {
        "windows": f"{windows.major}.{windows.minor}.{windows.build}" if windows else None,
        "npcap": npcap.version_text if npcap.version else None,
    }


def export_diagnostics(directory: Path, summary: str, detail: dict) -> dict[str, str]:
    # Both entries come from the same filtered UI snapshot.
    data = json.dumps(detail, ensure_ascii=False, indent=2)
    stem = datetime.now().strftime("BenchCAT-诊断信息-%Y%m%d-%H%M%S")
    for number in itertools.count():
        path = directory / (f"{stem}-{number}.zip" if number else f"{stem}.zip")
        try:
            archive = ZipFile(path, "x", compression=ZIP_DEFLATED)
        except FileExistsError:
            continue
        with archive:
            archive.writestr("摘要.txt", summary)
            archive.writestr("明细.json", data)
        return {"path": str(path)}
