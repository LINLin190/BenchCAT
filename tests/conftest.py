from pathlib import Path

import pytest

from ethercat_debug_tool.esi.parser import EsiDocument, EsiParser


@pytest.fixture(scope="session")
def workspace() -> Path:
    # Linked worktrees sit two levels deeper than the main checkout.
    parents = Path(__file__).resolve().parents
    return parents[5] if parents[2].name == ".worktree" else parents[3]


@pytest.fixture(scope="session")
def sample_esi(workspace: Path) -> EsiDocument:
    return EsiParser().parse(workspace / "ESI示例" / "SlaveCTT_900e80.xml")
