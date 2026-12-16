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
VERSION = re.compile(r"(?<![\d.])\d+\.\d+\.\d+(?!\.?\d)")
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


@unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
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

    def test_every_version_a_convention_names_is_one_of_its_tool_pins(self) -> None:
        for file in sorted(CONVENTIONS.glob("*.yaml")):
            rel = file.relative_to(REPO).as_posix()
            pinned = set(runtime.yq_json('[.["tool-pin"] // {} | .[]]', file))
            named = set(VERSION.findall(file.read_text(encoding="utf-8")))
            with self.subTest(convention=rel):
                self.assertEqual(
                    named - pinned, set(), f"{rel} names unpinned versions"
                )

    def test_each_convention_entry_shares_a_group_with_a_ci_entry(self) -> None:
        conventions = convention_tools(self.policy)
        ci_groups = {
            tool.get("group", name)
            for name, tool in self.policy["tools"].items()
            if name not in conventions
        }
        for name, tool in conventions.items():
            with self.subTest(tool=name):
                self.assertIn(tool.get("group"), ci_groups)

    def test_a_bump_rewrites_every_mention_of_the_version_in_the_convention(
        self,
    ) -> None:
        for name, tool in convention_tools(self.policy).items():
            with self.subTest(tool=name), tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                fields = tool.get("fields", [])
                for copied in {
                    tool["file"],
                    *(f.get("file", tool["file"]) for f in fields),
                }:
                    (work / copied).parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(REPO / copied, work / copied)
                file = work / tool["file"]
                key = tool["version"]
                old = pins.pin_for(key, file).read()
                local = {
                    **tool,
                    "file": str(file),
                    "fields": [
                        {**f, "file": str(work / f.get("file", tool["file"]))}
                        for f in fields
                    ],
                }
                rel = bump.Release(UNRELEASED, f"v{UNRELEASED}", NOW)
                with mock.patch.object(verify.Verifier, "registry"):
                    edits, _ = bump.planned_edits(local, rel, work, POLICY)
                pins.rewrite(edits)
                self.assertEqual(pins.pin_for(key, file).read(), UNRELEASED)
                text = file.read_text(encoding="utf-8")
                self.assertNotRegex(text, rf"(?<![\d.]){re.escape(old)}(?!\.?\d)")
                in_file = [
                    f for f in fields if f.get("file", tool["file"]) == tool["file"]
                ]
                self.assertEqual(text.count(UNRELEASED), 1 + len(in_file))


if __name__ == "__main__":
    unittest.main()
