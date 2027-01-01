from __future__ import annotations

import datetime as dt
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any, ClassVar
from unittest import mock

import pins
import policy as policy_mod
import publish
import runtime
from test_bump import DISARMED, NOW, POLICY, SCRIPT, THIRD, bump, release
from test_helpers import needs_yq, publish_context, publish_open_bump


class StandardsCooldownTest(unittest.TestCase):
    STANDARDS: ClassVar[dict[str, Any]] = {
        "schemaVersion": 2,
        "cooldownMinimumDays": 3,
        "cooldownDays": {"own": 0, "patch": 3, "minor": 3, "major": 7},
    }
    SYNCED_COPY = Path(".github/standards/dependabot-policy/policy.json")
    NAMES_STANDARDS = "standards_repository: melodic-software/standards\n"

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        cwd = Path.cwd()
        os.chdir(self.root)
        self.addCleanup(os.chdir, cwd)
        self.yaml = self.root / "policy.yaml"
        self.write(bump.SOURCE_CONTROL, self.NAMES_STANDARDS)
        self.standards = self.root / "standards"
        self.standards_policy = self.standards / bump.STANDARDS_DEPENDABOT_POLICY
        self.standards_policy.parent.mkdir(parents=True)

    def write(self, relative: Path, text: str) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def standards_say(self, doc: dict[str, Any]) -> None:
        self.standards_policy.write_text(json.dumps(doc), encoding="utf-8")

    def load_with_checkout(
        self, yaml_doc: dict[str, Any]
    ) -> tuple[dict[str, Any], mock.Mock]:
        with (
            mock.patch.object(runtime, "yq_json", return_value=yaml_doc),
            mock.patch.object(
                bump, "standards_checkout", return_value=self.standards
            ) as checkout,
        ):
            return bump.load_policy(self.yaml), checkout

    def load(self, yaml_doc: dict[str, Any]) -> dict[str, Any]:
        return self.load_with_checkout(yaml_doc)[0]

    def test_policy_without_cooldown_takes_the_standards_classes(self) -> None:
        self.standards_say(self.STANDARDS)
        policy, checkout = self.load_with_checkout({"tools": {}})
        checkout.assert_called_once_with()
        self.assertEqual(
            policy["cooldownDays"], {"own": 0, "patch": 3, "minor": 3, "major": 7}
        )
        self.assertEqual(bump.cooldown_days(policy, THIRD, "1.0.0", "2.0.0"), 7)
        self.assertEqual(bump.cooldown_days(policy, THIRD, "1.0.0", "1.0.1"), 3)

    def test_the_standards_repository_reads_its_own_policy(self) -> None:
        (self.root / bump.SOURCE_CONTROL).unlink()
        days = {"own": 0, "patch": 7, "minor": 7, "major": 7}
        self.write(
            Path(bump.STANDARDS_DEPENDABOT_POLICY), json.dumps({"cooldownDays": days})
        )
        repository = {"GITHUB_REPOSITORY": "melodic-software/standards"}
        with mock.patch.dict(os.environ, repository):
            policy, checkout = self.load_with_checkout({"tools": {}})
        checkout.assert_not_called()
        self.assertEqual(policy["cooldownDays"], days)

    def test_policy_cooldown_wins_over_the_standards_policy(self) -> None:
        self.standards_say(self.STANDARDS)
        own = {"own": 1, "patch": 2, "minor": 4, "major": 9}
        policy = self.load({"cooldownDays": own, "tools": {}})
        self.assertEqual(policy["cooldownDays"], own)
        self.assertEqual(bump.cooldown_days(policy, THIRD, "1.0.0", "2.0.0"), 9)

    def test_policy_cooldown_needs_no_standards_policy(self) -> None:
        own = {"own": 0, "patch": 3, "minor": 3, "major": 7}
        self.assertEqual(self.load({"cooldownDays": own})["cooldownDays"], own)

    def test_neither_source_fails_naming_both_paths(self) -> None:
        with self.assertRaises(SystemExit) as raised:
            self.load({"tools": {}})
        self.assertIn(str(self.yaml), str(raised.exception))
        self.assertIn(str(self.standards_policy), str(raised.exception))

    def test_standards_policy_missing_a_class_fails(self) -> None:
        self.standards_say({"cooldownDays": {"own": 0, "patch": 3, "minor": 3}})
        with self.assertRaisesRegex(SystemExit, "own, patch, minor, major"):
            self.load({"tools": {}})

    def test_standards_policy_with_a_non_integer_class_fails(self) -> None:
        days = {"own": False, "patch": 3, "minor": 3, "major": 7}
        self.standards_say({"cooldownDays": days})
        with self.assertRaisesRegex(SystemExit, "non-negative integer"):
            self.load({"tools": {}})

    def test_standards_policy_that_is_not_json_fails(self) -> None:
        self.standards_policy.write_text("{", encoding="utf-8")
        with self.assertRaisesRegex(SystemExit, "not valid JSON"):
            self.load({"tools": {}})

    def test_a_leftover_synced_copy_is_ignored_in_favor_of_standards(self) -> None:
        self.write(
            self.SYNCED_COPY,
            json.dumps(
                {"cooldownDays": {"own": 1, "patch": 2, "minor": 4, "major": 8}}
            ),
        )
        self.standards_say(self.STANDARDS)
        policy, checkout = self.load_with_checkout({"tools": {}})
        checkout.assert_called_once_with()
        self.assertEqual(policy["cooldownDays"], self.STANDARDS["cooldownDays"])

    def test_policy_cooldown_reads_no_standards(self) -> None:
        own = {"own": 0, "patch": 3, "minor": 3, "major": 7}
        policy, checkout = self.load_with_checkout({"cooldownDays": own})
        checkout.assert_not_called()
        self.assertEqual(policy["cooldownDays"], own)

    def test_naming_no_standards_repository_fails_closed(self) -> None:
        self.write(self.SYNCED_COPY, json.dumps(self.STANDARDS))
        self.standards_say(self.STANDARDS)
        for label, source_control, shown in [
            ("no source-control.yaml", None, "no standards_repository"),
            ("no key", "convention: conventional\n", "no standards_repository"),
            (
                "another repository",
                "standards_repository: other/standards\n",
                "other/standards",
            ),
        ]:
            with self.subTest(label):
                (self.root / bump.SOURCE_CONTROL).unlink(missing_ok=True)
                if source_control is not None:
                    self.write(bump.SOURCE_CONTROL, source_control)
                with (
                    mock.patch.object(runtime, "yq_json", return_value={"tools": {}}),
                    mock.patch.object(bump, "standards_checkout") as checkout,
                    self.assertRaises(SystemExit) as raised,
                ):
                    bump.load_policy(self.yaml)
                checkout.assert_not_called()
                self.assertIn(
                    f"automation.json#conventions.standardsRepository / docs/conventions/source-control.yaml names {shown}, not melodic-software/standards,"
                    " so no dependabot policy is read",
                    str(raised.exception),
                )

    def test_automation_json_standards_repository_works_without_source_control_yaml(
        self,
    ) -> None:
        (self.root / bump.SOURCE_CONTROL).unlink(missing_ok=True)
        self.write(
            policy_mod.AUTOMATION_JSON,
            json.dumps(
                {
                    "schemaVersion": 1,
                    "conventions": {
                        "standardsRepository": "melodic-software/standards"
                    },
                }
            ),
        )
        self.standards_say(self.STANDARDS)
        policy, checkout = self.load_with_checkout({"tools": {}})
        checkout.assert_called_once_with()
        self.assertEqual(policy["cooldownDays"], self.STANDARDS["cooldownDays"])

    def test_automation_json_without_conventions_falls_back_to_source_control_yaml(
        self,
    ) -> None:
        self.write(policy_mod.AUTOMATION_JSON, json.dumps({"schemaVersion": 1}))
        self.standards_say(self.STANDARDS)
        policy, checkout = self.load_with_checkout({"tools": {}})
        checkout.assert_called_once_with()
        self.assertEqual(policy["cooldownDays"], self.STANDARDS["cooldownDays"])

    def test_automation_json_other_standards_repository_overrides_source_control_yaml(
        self,
    ) -> None:
        self.write(
            policy_mod.AUTOMATION_JSON,
            json.dumps(
                {
                    "schemaVersion": 1,
                    "conventions": {"standardsRepository": "other/standards"},
                }
            ),
        )
        self.standards_say(self.STANDARDS)
        with (
            mock.patch.object(runtime, "yq_json", return_value={"tools": {}}),
            mock.patch.object(bump, "standards_checkout") as checkout,
            self.assertRaises(SystemExit) as raised,
        ):
            bump.load_policy(self.yaml)
        checkout.assert_not_called()
        self.assertIn(
            "automation.json#conventions.standardsRepository / docs/conventions/source-control.yaml names other/standards, not melodic-software/standards",
            str(raised.exception),
        )

    def test_a_refused_standards_repository_does_not_fall_back_to_source_control_yaml(
        self,
    ) -> None:
        self.standards_say(self.STANDARDS)
        for value in (False, "", " melodic-software/standards "):
            self.write(
                policy_mod.AUTOMATION_JSON,
                json.dumps({"conventions": {"standardsRepository": value}}),
            )
            with (
                self.subTest(value=value),
                mock.patch.object(runtime, "yq_json", return_value={"tools": {}}),
                mock.patch.object(bump, "standards_checkout") as checkout,
                self.assertRaises(SystemExit) as raised,
            ):
                bump.load_policy(self.yaml)
            checkout.assert_not_called()
            self.assertIn("not melodic-software/standards", str(raised.exception))

    def test_unreadable_standards_fails_closed(self) -> None:
        self.write(self.SYNCED_COPY, json.dumps(self.STANDARDS))
        temp = self.root / "temp"
        temp.mkdir()
        env = {"RUNNER_TEMP": str(temp), "STANDARDS_REF": "bad..ref"}
        with (
            mock.patch.dict(os.environ, env),
            mock.patch.object(runtime, "yq_json", return_value={"tools": {}}),
            self.assertRaisesRegex(
                SystemExit, "the standards dependabot policy could not be read"
            ),
        ):
            bump.load_policy(self.yaml)

    def test_cpython_source_waits_the_standards_patch_cooldown(self) -> None:
        self.standards_say(self.STANDARDS)
        policy = self.load({"tools": {}})
        uv = {
            "draft": False,
            "prerelease": False,
            "published_at": (NOW - dt.timedelta(days=2)).isoformat(),
            "tag_name": "0.9.0",
        }
        with (
            mock.patch.object(runtime, "gh_json", return_value=[uv]),
            self.assertRaisesRegex(bump.BumpError, "past the cooldown"),
        ):
            bump.list_releases({"type": "python-org"}, policy, NOW)


class LineTest(unittest.TestCase):
    def chosen(self, current: str, candidate: str, line: str) -> str | None:
        tool = {**THIRD, "line": line}
        picked = bump.select([release(candidate, 30)], current, POLICY, tool, NOW)
        return picked.chosen.version if picked.chosen else None

    def test_any_minor_takes_every_minor_and_no_major(self) -> None:
        self.assertEqual(self.chosen("0.11.0", "0.12.0", "any-minor"), "0.12.0")
        self.assertEqual(self.chosen("1.4.0", "1.9.0", "any-minor"), "1.9.0")
        self.assertIsNone(self.chosen("0.12.0", "1.0.0", "any-minor"))
        self.assertIsNone(self.chosen("1.9.0", "2.0.0", "any-minor"))

    def test_major_still_holds_the_minor_below_one(self) -> None:
        self.assertIsNone(self.chosen("0.11.0", "0.12.0", "major"))
        self.assertEqual(self.chosen("1.4.0", "1.9.0", "major"), "1.9.0")

    def test_the_newest_release_outside_the_line_past_its_cooldown_is_named(
        self,
    ) -> None:
        releases = [release("3.0.0", 6), release("2.1.0", 8), release("2.0.0", 90)]
        picked = bump.select(releases, "1.4.0", POLICY, {"line": "major", **THIRD}, NOW)
        self.assertIsNone(picked.chosen)
        self.assertEqual(picked.beyond_line, releases[0])
        self.assertEqual(picked.beyond_line_ready, releases[1])

    def test_nothing_is_ready_while_the_cooldown_holds_every_release_outside_the_line(
        self,
    ) -> None:
        held = release("2.0.0", 6)
        picked = bump.select([held], "1.4.0", POLICY, {"line": "major", **THIRD}, NOW)
        self.assertEqual(picked.beyond_line, held)
        self.assertIsNone(picked.beyond_line_ready)

    def load(self, tool: dict[str, Any]) -> dict[str, Any]:
        doc = {"cooldownDays": POLICY["cooldownDays"], "tools": {"x": tool}}
        with mock.patch.object(runtime, "yq_json", return_value=doc):
            return bump.load_policy(Path("policy.yaml"))

    def test_an_unknown_line_fails_and_names_the_file_the_tool_and_the_fix(
        self,
    ) -> None:
        for line in ("majr", "", None, 1, ["major"]):
            with self.subTest(line=line), self.assertRaises(SystemExit) as raised:
                self.load({"line": line})
            self.assertIn(
                f"policy.yaml: tool x: line {line!r} is not one of any-minor, major, minor."
                " Set the one",
                str(raised.exception),
            )

    def test_every_known_line_and_no_line_load(self) -> None:
        for tool in ({}, *({"line": line} for line in policy_mod.LINE_WIDTHS)):
            with self.subTest(tool=tool):
                self.assertEqual(self.load(tool)["tools"], {"x": tool})


@needs_yq
class PolicyFolderTest(unittest.TestCase):
    HEAD = "cooldownDays: {own: 0, patch: 1, minor: 2, major: 3}\n"

    def load(self, files: dict[str, str]) -> dict[str, Any]:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "policy"
            folder.mkdir()
            for name, text in files.items():
                (folder / name).write_text(text, encoding="utf-8")
            policy = bump.load_policy(folder)
            self.assertEqual(policy["_dir"], folder.resolve())
            return policy

    def test_the_files_of_a_folder_are_one_policy(self) -> None:
        policy = self.load(
            {
                "a.yaml": self.HEAD + "tools: {b: {line: major}}\n",
                "b.yml": "prNotes: [note]\n",
                "c.yaml": "tools: {a: {line: minor}}\n",
            }
        )
        self.assertEqual(
            policy["tools"], {"b": {"line": "major"}, "a": {"line": "minor"}}
        )
        self.assertEqual(policy["prNotes"], ["note"])
        self.assertEqual(policy["cooldownDays"]["major"], 3)

    def test_a_key_or_a_tool_in_two_files_is_refused(self) -> None:
        for second, named in (
            ("tools: {b: {line: minor}}\n", "b"),
            (self.HEAD, "cooldownDays"),
        ):
            with self.subTest(named=named), self.assertRaises(SystemExit) as raised:
                self.load(
                    {
                        "a.yaml": self.HEAD + "tools: {b: {line: major}}\n",
                        "c.yaml": second,
                    }
                )
            self.assertIn("c.yaml: another file of ", str(raised.exception))
            self.assertIn(f" also sets {named}. ", str(raised.exception))

    def test_a_folder_without_a_policy_file_is_refused(self) -> None:
        with self.assertRaisesRegex(SystemExit, "holds no policy file"):
            self.load({"notes.txt": ""})


REPO = SCRIPT.parents[3]


OWN_POLICY = REPO / ".github" / "version-bump" / "policy.yaml"


@needs_yq
class OwnPolicyPinsTest(unittest.TestCase):
    policy: ClassVar[dict[str, Any]]

    @classmethod
    def setUpClass(cls) -> None:
        cls.policy = runtime.yq_json(".", OWN_POLICY)

    def assert_one_line(self, path: Any, file: Path) -> str:
        return pins.pin_for(path, file).plan("__probe__").old

    def test_cooldowns_come_from_the_standards_org_policy(self) -> None:
        self.assertNotIn("cooldownDays", self.policy)

    def test_every_tool_sets_a_line(self) -> None:
        for name, tool in self.policy["tools"].items():
            with self.subTest(tool=name):
                self.assertIn(tool.get("line"), policy_mod.LINE_WIDTHS)

    def test_every_version_and_field_pin_is_on_one_line(self) -> None:
        for name, tool in self.policy["tools"].items():
            with self.subTest(tool=name):
                file = REPO / tool["file"]
                scalar = self.assert_one_line(tool["version"], file)
                self.assertIsNotNone(
                    bump.parse_version(bump.pinned_version(tool, scalar))
                )
                for item in tool.get("fields", []):
                    self.assert_one_line(
                        item["path"], REPO / item.get("file", tool["file"])
                    )

    def test_a_digest_that_names_an_asset_has_a_checksums_file(self) -> None:
        for name, tool in self.policy["tools"].items():
            with self.subTest(tool=name):
                named = [
                    f for f in tool.get("fields", []) if "asset" in f.get("digest", {})
                ]
                self.assertTrue(not named or "checksums" in tool.get("verify", {}))

    def test_tools_in_one_group_pin_the_same_release(self) -> None:
        tools = self.policy["tools"]
        for group, names in bump.group_units(tools).items():
            with self.subTest(group=group):
                versions = {
                    bump.pinned_version(
                        tools[n],
                        pins.pin_for(
                            tools[n]["version"], REPO / tools[n]["file"]
                        ).read(),
                    )
                    for n in names
                }
                self.assertEqual(len(versions), 1, f"{group} pins {sorted(versions)}")

    def test_hadolint_digests_come_from_the_release_checksums_file(self) -> None:
        x64, arm64 = "a" * 64, "b" * 64
        entry = self.policy["tools"]["hadolint-static-analysis"]
        tool = {**entry, "file": str(REPO / entry["file"])}
        rel = bump.Release("9.9.9", "v9.9.9", NOW)
        with tempfile.TemporaryDirectory() as tmp:
            sums = Path(tmp) / "checksums.sha256"
            sums.write_text(
                f"{arm64} *hadolint-linux-arm64\n{x64} *hadolint-linux-x86_64\n",
                encoding="utf-8",
            )
            with (
                mock.patch.object(
                    bump.Verifier, "download_asset", return_value=sums
                ) as download,
                mock.patch.object(
                    runtime, "fetch", side_effect=bump.BumpError("returned error: 404")
                ),
            ):
                edits, _ = bump.planned_edits(tool, rel, Path(tmp), self.policy)
        download.assert_called_once_with("checksums.sha256")
        self.assertEqual([e.new for e in edits], ["9.9.9", x64, arm64])


class LaneGateTest(unittest.TestCase):
    def test_publish_arms_a_bump_only_once_both_lanes_reviewed_the_tip(self) -> None:
        def verdict(lane: str, sha: str, findings: int = 0) -> str:
            body = (
                f"<!-- claude-lane-reviewed-head lane={lane} sha={sha} -->\n"
                "<!-- claude-lane-reviewed-base ref=main merge-base=none caller=x -->\n"
                f"**{lane}** reviewed `{sha}`: read 2 of 2 changed file(s); "
                f"{findings} finding(s), 0 as inline comments."
            )
            return json.dumps(body) + "\n"

        sha, old_sha = "a" * 40, "b" * 40
        both = verdict("claude-review", sha) + verdict("claude-security-review", sha)
        partial = json.dumps(
            f"<!-- claude-lane-reviewed-head lane=claude-security-review sha={sha} -->\n"
            f"**claude-security-review** partial review of `{sha}`: read 1 of 2 changed "
            "file(s). 0 finding(s) in what was read, 0 as inline comments. "
            "This head is not reviewed."
        )
        quoted = json.dumps(
            f"see <!-- claude-lane-reviewed-head lane=claude-security-review sha={sha} -->\n"
            f"**claude-security-review** reviewed `{sha}`: read 2 of 2 changed file(s); "
            "0 finding(s), 0 as inline comments."
        )
        cases = {
            "no verdict": ("", "claude-review and claude-security-review"),
            "one lane": (verdict("claude-review", sha), "claude-security-review"),
            "older head": (
                verdict("claude-review", old_sha)
                + verdict("claude-security-review", old_sha),
                "claude-review and claude-security-review",
            ),
            "summary-only finding": (
                verdict("claude-review", sha)
                + verdict("claude-security-review", sha, findings=1),
                "claude-security-review",
            ),
            "partial review": (
                verdict("claude-review", sha) + partial + "\n",
                "claude-security-review",
            ),
            "marker not opening the comment": (
                verdict("claude-review", sha) + quoted + "\n",
                "claude-security-review",
            ),
            "both lanes": (both, None),
        }
        rowsets = {
            "patch": [{"tool": "x", "current": "2.9.0", "target": "2.9.1"}],
            "major": [{"tool": "x", "current": "2.9.0", "target": "3.0.0"}],
            "0.x to 1.0": [
                {"current": "1.4.0", "target": "1.5.0"},
                {"current": "0.24.2", "target": "1.0.0"},
            ],
        }
        for (name, (comments, waiting)), (kind, rows) in (
            (c, r) for c in cases.items() for r in rowsets.items()
        ):

            def fake_run(
                args: list[str], *, _comments: str = comments, **_: Any
            ) -> str:
                if args[0] == "node":
                    return "null"
                if "--paginate" not in args:
                    return ""
                self.assertIn('.user.login == "github-actions[bot]"', args[-1])
                self.assertIn(
                    '.user.login == "melodic-automation-lanes[bot]"', args[-1]
                )
                return _comments

            with self.subTest(name, rows=kind):
                pin, armed = publish_open_bump(9, sha, rows, fake_run)
                if waiting is None:
                    command = [
                        "gh",
                        "pr",
                        "merge",
                        "9",
                        "-R",
                        "o/r",
                        "--auto",
                        "--squash",
                    ]
                    self.assertEqual(armed, [[*command, "--match-head-commit", sha]])
                    self.assertTrue(pin["autoMerge"])
                else:
                    self.assertEqual(armed, [], "an unreviewed bump must not be armed")
                    self.assertFalse(pin["autoMerge"])
                    self.assertEqual(
                        pin["detail"], f"waits for {waiting} on {sha[:12]}"
                    )

    def test_a_bump_unreviewed_past_the_stall_limit_fails(self) -> None:
        stale = (dt.datetime.now(dt.UTC) - dt.timedelta(days=4)).isoformat()
        fresh = (dt.datetime.now(dt.UTC) - dt.timedelta(days=1)).isoformat()
        pin = {"pr": 9}
        with (
            mock.patch.object(bump, "unreviewed_lanes", return_value=["claude-review"]),
            mock.patch.object(runtime, "run_raw", return_value=DISARMED) as run_raw,
        ):
            bump.arm_auto_merge(pin, [], "o/r", {"sha": "a" * 40, "date": fresh})
            self.assertFalse(pin["autoMerge"])
            with self.assertRaisesRegex(
                bump.BumpError, r"waits for claude-review .* for 4 days"
            ):
                bump.arm_auto_merge(pin, [], "o/r", {"sha": "a" * 40, "date": stale})
            self.assertNotIn(
                "--auto", [a for c in run_raw.call_args_list for a in c.args[0]]
            )

    def test_an_already_open_bump_still_unknown_says_so(self) -> None:
        open_pr = {
            "number": 9,
            "body": "<!-- version-bump-targets: t -->",
            "mergeable": "UNKNOWN",
        }
        pin = {"branch": "b", "name": "n", "targets": "t"}
        hooks = publish.PublishHooks(
            own_prs=lambda *_: [open_pr],
            branch_tip=lambda *_: {"sha": "a" * 40, "date": "x"},
            arm_auto_merge=lambda *_: None,
        )
        bump.publish_bump(pin, [], publish_context(Path(), hooks))
        self.assertEqual(pin["outcome"], "already-open")
        self.assertEqual(
            pin["detail"], f"mergeable still UNKNOWN after {bump.MERGEABLE_TRIES} reads"
        )


if __name__ == "__main__":
    unittest.main()
