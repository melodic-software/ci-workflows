"""Unit tests for each: entries: one tool per record, and per-record overrides."""

from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from pathlib import Path
from typing import Any, ClassVar

import advisories
import pins
import runtime
from test_bump import NOW, POLICY, bump, release
from test_winget import EACH_YAML, WINGET


@unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
class EachTest(unittest.TestCase):
    """`each:` expands one policy entry into a tool per record of a YAML or JSON list."""

    YAML: ClassVar[dict[str, Any]] = EACH_YAML
    JSON: ClassVar[dict[str, Any]] = {
        **YAML,
        "file": str(WINGET / "records.json"),
        "each": ".packages",
        "where": {"updates": "lock"},
        "group": "winget-machine",
    }

    def test_yaml_records_become_tools_named_entry_slash_id(self) -> None:
        entry = {**self.YAML, "where": {"updates": "lock"}}
        tools = bump.expand_each({"winget-user": entry, "other": {"file": "f"}})
        self.assertEqual(
            list(tools),
            [
                "winget-user/jqlang.jq",
                "winget-user/MikeFarah.yq",
                "winget-user/GitHub.cli",
                "winget-user/twpayne.chezmoi",
                "winget-user/sharkdp.hyperfine",
                "other",
            ],
        )
        gh = tools["winget-user/GitHub.cli"]
        self.assertEqual(gh["version"], ".packages.windows.winget[3].version")
        self.assertEqual(gh["source"], {"type": "winget-pkgs", "package": "GitHub.cli"})
        self.assertEqual(gh["group"], "winget-user")
        self.assertEqual(gh["class"], "third-party")
        self.assertNotIn("each", gh)
        self.assertEqual(pins.read_pin(gh["version"], Path(gh["file"])), "2.97.0")

    def test_where_keeps_only_records_matching_every_field(self) -> None:
        everything = bump.expand_each({"w": self.YAML})
        self.assertIn("w/Obsidian.Obsidian", everything)
        self.assertEqual(len(everything), 6)
        locked_everywhere = bump.expand_each(
            {"w": {**self.YAML, "where": {"updates": "lock", "hosts": "all"}}}
        )
        self.assertEqual(
            list(locked_everywhere),
            ["w/jqlang.jq", "w/MikeFarah.yq", "w/GitHub.cli", "w/twpayne.chezmoi"],
        )

    def test_json_records_expand_and_their_pin_rewrites_in_place(self) -> None:
        tools = bump.expand_each({"m": self.JSON})
        self.assertNotIn("m/Mozilla.Firefox", tools)
        zip7 = tools["m/7zip.7zip"]
        self.assertEqual(zip7["version"], ".packages[2].version")
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "records.json")
            shutil.copyfile(WINGET / "records.json", file)
            text = runtime.read_exact(file)
            pin = pins.pin_for(zip7["version"], file, by_path=True)
            edit = pin.plan("26.06")
            pins.rewrite([edit])
            expected = json.loads(text)
            expected["packages"][2]["version"] = "26.06"
            self.assertEqual(json.loads(runtime.read_exact(file)), expected)
            self.assertEqual(edit.old, "26.04")

    def test_json_records_sharing_a_version_bump_only_the_named_one(self) -> None:
        before = (
            '{\n  "packages": [\n'
            '    {\n      "id": "A.One",\n      "version": "1.0.0"\n    },\n'
            '    {\n      "id": "B.Two",\n      "version": "1.0.0",\n      "hosts": ["h"]\n    },\n'
            '    {"id": "C.Three", "version": "1.0.0", "commands": ["c"]}\n'
            "  ]\n}\n"
        )
        after = before.replace(
            '"B.Two",\n      "version": "1.0.0"', '"B.Two",\n      "version": "1.1.0"'
        )
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "records.json")
            file.write_text(before, encoding="utf-8")
            entry = {**self.JSON, "file": str(file), "where": {}}
            entry["source"] = {"type": "github-release"}
            tool = bump.expand_each({"m": entry})["m/B.Two"]
            rel = bump.Release("1.1.0", "v1.1.0", NOW)
            edits, _ = bump.planned_edits(tool, rel, Path(tmp), POLICY)
            pins.rewrite(edits)
            self.assertEqual(file.read_bytes(), after.encode())

    def test_a_json_pin_outside_each_is_still_edited_by_line(self) -> None:
        before = (
            '{\n  "inputs": {\n    "a-b": {\n      "default": "1.0.0"\n    }\n  }\n}\n'
        )
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "action.json")
            file.write_text(before, encoding="utf-8")
            tool = {
                "file": str(file),
                "version": '.inputs["a-b"].default',
                "source": {"type": "github-release"},
            }
            rel = bump.Release("1.1.0", "v1.1.0", NOW)
            edits, _ = bump.planned_edits(tool, rel, Path(tmp), POLICY)
            self.assertEqual(edits[0].line, 4)
            pins.rewrite(edits)
            self.assertEqual(
                file.read_text(encoding="utf-8"), before.replace("1.0.0", "1.1.0")
            )

    def test_an_unquoted_float_like_yaml_version_fails_the_policy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "records.yaml")
            file.write_text(
                "l:\n  - {id: 7zip.7zip, version: 26.04}\n", encoding="utf-8"
            )
            with self.assertRaisesRegex(SystemExit, r"7zip\.7zip.*26\.04.*quote"):
                bump.expand_each({"w": {**self.YAML, "file": str(file), "each": ".l"}})

    def test_a_duplicate_id_fails_the_policy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "dup.yaml")
            file.write_text(
                "l:\n  - {id: a.b, version: 1.0.0}\n  - {id: a.b, version: 2.0.0}\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(SystemExit, "a.b"):
                bump.expand_each({"w": {**self.YAML, "file": str(file), "each": ".l"}})


class FastTrackTest(unittest.TestCase):
    """An each: record's overrides give an official vendor's package a zero-day cooldown."""

    ENTRY: ClassVar[dict[str, Any]] = {
        **EACH_YAML,
        "where": {"updates": "lock"},
        "overrides": {
            "GitHub.cli": {
                "cooldownDays": 0,
                "advisoryPackage": {"ecosystem": "go", "name": "github.com/cli/cli/v2"},
            }
        },
    }

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_an_override_moves_only_its_record_on_both_clocks(self) -> None:
        tools = bump.expand_each({"winget-user": self.ENTRY})
        gh, jq = tools["winget-user/GitHub.cli"], tools["winget-user/jqlang.jq"]
        self.assertEqual(advisories.package_of(gh), ("go", "github.com/cli/cli/v2"))
        self.assertIsNone(advisories.package_of(jq), "winget-pkgs names no ecosystem")
        self.assertEqual(gh["source"], {"type": "winget-pkgs", "package": "GitHub.cli"})
        self.assertNotIn("overrides", gh)
        self.assertNotIn("cooldownDays", jq)
        sel = bump.select([release("2.98.0", 0)], "2.97.0", POLICY, gh, NOW)
        if sel.chosen is None:
            self.fail("expected chosen release")
        self.assertEqual(sel.chosen.version, "2.98.0")
        self.assertIsNone(
            bump.select([release("1.8.2", 0)], "1.8.1", POLICY, jq, NOW).chosen
        )
        row = {
            "sourceType": "github-tag",
            "targetCooldown": bump.cooldown_days(POLICY, gh, "2.97.0", "3.0.0"),
        }
        self.assertEqual(
            bump.tag_cooldown([row]), 0, "no wait from the bot's commit either"
        )

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_an_override_naming_no_record_or_a_record_field_fails_the_policy(
        self,
    ) -> None:
        typo = {**self.ENTRY, "overrides": {"GitHub.cIi": {"cooldownDays": 0}}}
        with self.assertRaisesRegex(
            SystemExit, r"overrides name no record .*GitHub\.cIi"
        ):
            bump.expand_each({"w": typo})
        moved = {
            **self.ENTRY,
            "overrides": {"GitHub.cli": {"version": "x", "file": "f"}},
        }
        with self.assertRaisesRegex(SystemExit, "overrides cannot set file, version"):
            bump.expand_each({"w": moved})
        unlocked = {
            **self.ENTRY,
            "overrides": {"Obsidian.Obsidian": {"cooldownDays": 0}},
        }
        self.assertNotIn("w/Obsidian.Obsidian", bump.expand_each({"w": unlocked}))


if __name__ == "__main__":
    unittest.main()
