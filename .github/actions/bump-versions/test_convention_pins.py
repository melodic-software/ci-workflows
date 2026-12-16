"""The ShellCheck versions that the ecosystem conventions name move with CI's own pin."""

from __future__ import annotations

import re
import shutil
import tempfile
import unittest
from pathlib import Path

import pins
import runtime
from test_bump import NOW, POLICY, bump

REPO = Path(__file__).resolve().parents[3]
OWN_POLICY = REPO / ".github" / "version-bump" / "policy.yaml"
CONVENTIONS = (
    "docs/conventions/ecosystems/bash.yaml",
    "docs/conventions/ecosystems/yaml.yaml",
)
UNRELEASED = "99.99.99"


class ShellcheckConventionPinsTest(unittest.TestCase):
    def test_a_patch_bump_rewrites_the_conventions_tool_pin_and_install_hint(
        self,
    ) -> None:
        tools = runtime.yq_json(".tools", OWN_POLICY)
        group = [t for t in tools.values() if t.get("group") == "shellcheck"]
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for name in CONVENTIONS:
                (work / name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(REPO / name, work / name)
            for tool in (t for t in group if t["file"] in CONVENTIONS):
                local = {
                    **tool,
                    "file": str(work / tool["file"]),
                    "fields": [
                        {**f, "file": str(work / f.get("file", tool["file"]))}
                        for f in tool.get("fields", [])
                    ],
                }
                rel = bump.Release(UNRELEASED, f"v{UNRELEASED}", NOW)
                edits, _ = bump.planned_edits(local, rel, work, POLICY)
                pins.rewrite(edits)
            for name in CONVENTIONS:
                with self.subTest(convention=name):
                    file = work / name
                    self.assertEqual(
                        pins.pin_for('.["tool-pin"].shellcheck', file).read(),
                        UNRELEASED,
                    )
                    hint = runtime.yq_json('.["install-hint"]', file)
                    self.assertIn(f"shellcheck {UNRELEASED}", hint)
                    self.assertEqual(
                        re.findall(r"shellcheck (\d[\d.]*)", hint), [UNRELEASED]
                    )


if __name__ == "__main__":
    unittest.main()
