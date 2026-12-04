"""plugin.yaml parses strictly and tells the truth about what register() does."""
from pathlib import Path

import yaml

from fakes import FakeCtx

MANIFEST = yaml.safe_load((Path(__file__).resolve().parents[1] / "plugin.yaml").read_text())


def test_matches_registration():
    import hermes_room
    ctx = FakeCtx()
    hermes_room.register(ctx)
    assert MANIFEST["name"] == "hermes-room" and MANIFEST["license"] == "GPL-3.0-only"
    assert sorted(MANIFEST["provides_tools"]) == sorted(ctx.tools)
    assert sorted(MANIFEST["provides_hooks"]) == sorted(ctx.hooks)
    assert set(ctx.cli) == {"room"}
    assert {t["toolset"] for t in ctx.tools.values()} == {"room"}
    assert not any(t["check_fn"]() for t in ctx.tools.values())  # off until owner_only is set


def test_every_setting_is_declared():
    import re
    sources = "".join(p.read_text() for p in Path(__file__).resolve().parents[1].glob("*.py"))
    used = set(re.findall(r'config\("(\w+)"', sources))
    assert used == set(MANIFEST["config_schema"])
    for spec in MANIFEST["config_schema"].values():
        assert isinstance(spec["description"], str) and spec["description"]
    assert MANIFEST["config_schema"]["owner_only"]["default"] is False
    assert MANIFEST["config_schema"]["room_origins"]["default"] == []
