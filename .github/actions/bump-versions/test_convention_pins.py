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


def localized(tool: dict[str, Any], work: Path) -> dict[str, Any]:
    """tool with its file and every field's file copied under work and pointed there."""
    fields = tool.get("fields", [])
    for copied in {tool["file"], *(f.get("file", tool["file"]) for f in fields)}:
        (work / copied).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(REPO / copied, work / copied)
    return {
        **tool,
        "file": str(work / tool["file"]),
        "fields": [
            {**f, "file": str(work / f.get("file", tool["file"]))} for f in fields
        ],
    }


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

    def test_each_convention_entry_moves_like_its_ci_entries(self) -> None:
        conventions = convention_tools(self.policy)
        for name, tool in conventions.items():
            partners = {
                ci: entry
                for ci, entry in self.policy["tools"].items()
                if ci not in conventions and entry.get("group", ci) == tool.get("group")
            }
            for ci, entry in partners.items():
                for key in ("line", "source", "class"):
                    with self.subTest(tool=name, ci=ci, key=key):
                        self.assertEqual(tool.get(key), entry.get(key))

    def test_a_bump_rewrites_every_mention_of_the_version_in_the_convention(
        self,
    ) -> None:
        for name, tool in convention_tools(self.policy).items():
            with self.subTest(tool=name), tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                fields = tool.get("fields", [])
                local = localized(tool, work)
                file = Path(local["file"])
                key = tool["version"]
                old = pins.pin_for(key, file).read()
                mention = rf"(?<![\d.]){re.escape(old)}(?!\.?\d)"
                before = len(re.findall(mention, file.read_text(encoding="utf-8")))
                rel = bump.Release(UNRELEASED, f"v{UNRELEASED}", NOW)
                with mock.patch.object(verify.Verifier, "registry"):
                    edits, _ = bump.planned_edits(local, rel, work, POLICY)
                pins.rewrite(edits)
                self.assertEqual(pins.pin_for(key, file).read(), UNRELEASED)
                text = file.read_text(encoding="utf-8")
                in_file = [
                    f for f in fields if f.get("file", tool["file"]) == tool["file"]
                ]
                self.assertEqual(text.count(UNRELEASED), 1 + len(in_file))
                self.assertEqual(
                    len(re.findall(mention, text)), before - 1 - len(in_file)
                )
                others = runtime.yq_json('[.["tool-pin"] // {} | .[]]', file)
                if old not in others:
                    self.assertNotRegex(text, mention)


@unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
class PowerShellCheckCmdTest(unittest.TestCase):
    """The bot may move the analyzer version in powershell.yaml's check-cmd and nothing else."""

    CHECK_CMD = (
        'check-cmd: "pwsh -NoProfile -File .github/actions/psscriptanalyzer/Invoke-Pssa.ps1'
        ' -Settings PSScriptAnalyzerSettings.psd1 -AnalyzerVersion {}"'
    )
    tool: dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        policy = runtime.yq_json(".", OWN_POLICY)
        cls.tool = policy["tools"]["psscriptanalyzer-powershell-convention"]

    def planted(self, work: Path, check_cmd: str) -> dict[str, Any]:
        """The entry over a copy of powershell.yaml whose check-cmd line is check_cmd."""
        local = localized(self.tool, work)
        file = Path(local["file"])
        lines = file.read_text(encoding="utf-8").splitlines(keepends=True)
        file.write_text(
            "".join(
                check_cmd + "\n" if line.startswith("check-cmd:") else line
                for line in lines
            ),
            encoding="utf-8",
        )
        return local

    @staticmethod
    def bump_to(local: dict[str, Any], version: str, work: Path) -> None:
        rel = bump.Release(version, version, NOW)
        with mock.patch.object(verify.Verifier, "registry"):
            edits, _ = bump.planned_edits(local, rel, work, POLICY)
        pins.rewrite(edits)

    @staticmethod
    def check_cmd(local: dict[str, Any]) -> str:
        lines = Path(local["file"]).read_text(encoding="utf-8").splitlines()
        return next(line for line in lines if line.startswith("check-cmd:"))

    def test_a_release_moves_the_analyzer_version_in_check_cmd(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            local = self.planted(Path(tmp), self.CHECK_CMD.format("1.0.0"))
            self.bump_to(local, "1.26.0", Path(tmp))
            self.assertEqual(self.check_cmd(local), self.CHECK_CMD.format("1.26.0"))

    def test_a_version_with_text_after_it_is_never_written(self) -> None:
        for version in (
            "1.26.0; rm -rf x",
            "1.26.0 extra",
            "1.26.0\n",
            '1.26.0" -Fix "',
            "\uff11.26.0",
        ):
            with self.subTest(version=version), tempfile.TemporaryDirectory() as tmp:
                local = self.planted(Path(tmp), self.CHECK_CMD.format("1.0.0"))
                with self.assertRaisesRegex(runtime.BumpError, "not a plain version"):
                    self.bump_to(local, version, Path(tmp))
                self.assertEqual(self.check_cmd(local), self.CHECK_CMD.format("1.0.0"))

    def test_a_build_suffix_the_field_cannot_hold_is_not_written(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            local = self.planted(Path(tmp), self.CHECK_CMD.format("1.0.0"))
            with self.assertRaisesRegex(runtime.BumpError, "would not read back"):
                self.bump_to(local, "1.26.0+8", Path(tmp))
            self.assertEqual(self.check_cmd(local), self.CHECK_CMD.format("1.0.0"))

    def test_a_check_cmd_changed_elsewhere_is_not_bumped(self) -> None:
        changed = (
            self.CHECK_CMD.format("1.0.0 -Fix"),
            self.CHECK_CMD.format("1.0.0; rm -rf x"),
            self.CHECK_CMD.format("1.0.0").replace('"pwsh', '"curl x | sh; pwsh'),
            self.CHECK_CMD.format("1.0.0").replace("Settings.psd1", "Other.psd1"),
        )
        for planted in changed:
            with self.subTest(planted=planted), tempfile.TemporaryDirectory() as tmp:
                local = self.planted(Path(tmp), planted)
                with self.assertRaisesRegex(
                    runtime.BumpError, r"AnalyzerVersion.*\(0 found\)"
                ):
                    self.bump_to(local, "1.26.0", Path(tmp))
                self.assertEqual(self.check_cmd(local), planted)


if __name__ == "__main__":
    unittest.main()
