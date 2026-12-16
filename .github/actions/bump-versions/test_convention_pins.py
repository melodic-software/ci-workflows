"""The tool versions the ecosystem conventions share with CI move with CI's own pins."""

from __future__ import annotations

import re
import shutil
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import pins
import runtime
import verify
from test_bump import NOW, POLICY, bump

REPO = Path(__file__).resolve().parents[3]
OWN_POLICY = REPO / ".github" / "version-bump" / "policy.yaml"
CONVENTIONS = REPO / "docs" / "conventions" / "ecosystems"
NOT_CI_PINS = {
    "go": "the module's go.mod; CI sets up the caller's go-version-file",
    "dotnet-sdk": "the root global.json, which no CI action pins",
}
UNRELEASED = "99.99.99"
TOOL_PIN_KEY = re.compile(r'^\.\["tool-pin"\]\.(?:(\w+)|"([^"]+)")$')


def convention_tools(policy: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {
        name: tool
        for name, tool in policy["tools"].items()
        if tool["file"].startswith("docs/conventions/")
    }


def tool_pin_key(tool: dict[str, Any]) -> str:
    match = TOOL_PIN_KEY.match(tool["version"])
    if match is None:
        raise AssertionError(f"{tool['version']} is not a tool-pin key")
    return match.group(1) or match.group(2)


class ConventionPinsTest(unittest.TestCase):
    policy: dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        cls.policy = runtime.yq_json(".", OWN_POLICY)

    def test_every_tool_pin_moves_with_ci_or_ci_moves_it_by_hand(self) -> None:
        moved = {
            (tool["file"], tool_pin_key(tool))
            for tool in convention_tools(self.policy).values()
        }
        by_hand = {e["tool"] for e in self.policy["exceptions"]}
        for file in sorted(CONVENTIONS.glob("*.yaml")):
            rel = file.relative_to(REPO).as_posix()
            for key in runtime.yq_json('.["tool-pin"] // {} | keys', file):
                with self.subTest(convention=rel, tool=key):
                    self.assertTrue(
                        (rel, key) in moved or key in by_hand or key in NOT_CI_PINS,
                        f"{rel} pins {key} with no policy entry to move it",
                    )

    def test_a_bump_rewrites_every_mention_of_the_version_in_the_convention(
        self,
    ) -> None:
        for name, tool in convention_tools(self.policy).items():
            with self.subTest(tool=name), tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                file = work / tool["file"]
                file.parent.mkdir(parents=True)
                shutil.copyfile(REPO / tool["file"], file)
                key = tool["version"]
                old = pins.pin_for(key, file).read()
                local = {
                    **tool,
                    "file": str(file),
                    "fields": [
                        {**f, "file": str(file)} for f in tool.get("fields", [])
                    ],
                }
                rel = bump.Release(UNRELEASED, f"v{UNRELEASED}", NOW)
                with mock.patch.object(verify.Verifier, "registry"):
                    edits, _ = bump.planned_edits(local, rel, work, POLICY)
                pins.rewrite(edits)
                self.assertEqual(pins.pin_for(key, file).read(), UNRELEASED)
                text = file.read_text(encoding="utf-8")
                self.assertNotRegex(text, rf"(?<![\w.]){re.escape(old)}(?![\w.])")
                self.assertEqual(
                    text.count(UNRELEASED), 1 + len(tool.get("fields", []))
                )


if __name__ == "__main__":
    unittest.main()
