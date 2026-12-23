"""Unit tests for the version-bump policy: standards cooldowns, this repository's own pins and the lane gate."""

from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from typing import Any, ClassVar
from unittest import mock

import pins
import runtime
from test_bump import DISARMED, NOW, SCRIPT, THIRD, bump


class StandardsCooldownTest(unittest.TestCase):
    """cooldownDays come from the policy file, else the standards dependabot-policy.

    The standards policy is read only from the standards repository the repository's
    docs/conventions/source-control.yaml names; a synced copy is never read.
    """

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
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
        policy, checkout = self.load_with_checkout({"tools": {}})
        checkout.assert_called_once_with()
        self.assertEqual(
            policy["cooldownDays"], {"own": 0, "patch": 3, "minor": 3, "major": 7}
        )
        self.assertEqual(bump.cooldown_days(policy, THIRD, "1.0.0", "2.0.0"), 7)
        self.assertEqual(bump.cooldown_days(policy, THIRD, "1.0.0", "1.0.1"), 3)

    def test_policy_cooldown_wins_over_the_standards_policy(self) -> None:
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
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
        self.standards_policy.write_text(
            json.dumps({"cooldownDays": {"own": 0, "patch": 3, "minor": 3}}),
            encoding="utf-8",
        )
        with self.assertRaisesRegex(SystemExit, "own, patch, minor, major"):
            self.load({"tools": {}})

    def test_standards_policy_with_a_non_integer_class_fails(self) -> None:
        days = {"own": False, "patch": 3, "minor": 3, "major": 7}
        self.standards_policy.write_text(
            json.dumps({"cooldownDays": days}), encoding="utf-8"
        )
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
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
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
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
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
                    f"source-control.yaml names {shown}, not melodic-software/standards,"
                    " so no dependabot policy is read",
                    str(raised.exception),
                )

    def test_unreadable_standards_fails_closed(self) -> None:
        """The real download-standards read: a ref it cannot resolve fails the run."""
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
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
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


REPO = SCRIPT.parents[3]


OWN_POLICY = REPO / ".github" / "version-bump" / "policy.yaml"


@unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
class OwnPolicyPinsTest(unittest.TestCase):
    """This repository's own policy: every pin it names is one line a bump can rewrite."""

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
                self.assertIn(tool.get("line"), {"major", "minor"})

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

    def test_tools_in_one_group_pin_the_same_release(self) -> None:
        tools = self.policy["tools"]
        for group, names in bump.group_units(tools).items():
            with self.subTest(group=group):
                versions = {
                    bump.pinned_version(
                        tools[n],
                        self.assert_one_line(
                            tools[n]["version"], REPO / tools[n]["file"]
                        ),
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
    """A bump arms only once both AI review lanes posted a clean verdict on its tip."""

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
        marker = "<!-- version-bump-targets: t -->"
        open_pr = {"number": 9, "body": marker, "mergeable": "MERGEABLE"}
        tip = {
            "sha": sha,
            "date": (dt.datetime.now(dt.UTC) - dt.timedelta(days=1)).isoformat(),
        }
        for (name, (comments, waiting)), (kind, rows) in (
            (c, r) for c in cases.items() for r in rowsets.items()
        ):

            def fake_run(
                args: list[str], *, _comments: str = comments, **_: Any
            ) -> str:
                if "--paginate" not in args:
                    return ""
                self.assertIn('.user.login == "github-actions[bot]"', args[-1])
                self.assertIn(
                    '.user.login == "melodic-automation-lanes[bot]"', args[-1]
                )
                return _comments

            with (
                self.subTest(name, rows=kind),
                mock.patch.object(bump, "own_prs", return_value=[open_pr]),
                mock.patch.object(bump, "branch_tip", return_value=tip),
                mock.patch.object(runtime, "run", side_effect=fake_run) as run,
                mock.patch.object(runtime, "run_raw", return_value=DISARMED),
            ):
                pin = {"branch": "b", "name": "n", "targets": "t"}
                bump.publish_bump(
                    pin, rows, Path(), "o/r", "base", "app", "u", {}, "main"
                )
                armed = [c.args[0] for c in run.call_args_list if "--auto" in c.args[0]]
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
                        pin["detail"],
                        f"waits for {waiting} on {sha[:12]}",
                    )

    def test_a_bump_unreviewed_past_the_stall_limit_fails(self) -> None:
        stale = (dt.datetime.now(dt.UTC) - dt.timedelta(days=4)).isoformat()
        fresh = (dt.datetime.now(dt.UTC) - dt.timedelta(days=1)).isoformat()
        pin = {"pr": 9}
        with (
            mock.patch.object(bump, "unreviewed_lanes", return_value=["claude-review"]),
            mock.patch.object(runtime, "run_raw", return_value=DISARMED),
            mock.patch.object(runtime, "run") as run,
        ):
            bump.arm_auto_merge(pin, [], "o/r", {"sha": "a" * 40, "date": fresh})
            self.assertFalse(pin["autoMerge"])
            with self.assertRaisesRegex(
                bump.BumpError, r"waits for claude-review .* for 4 days"
            ):
                bump.arm_auto_merge(pin, [], "o/r", {"sha": "a" * 40, "date": stale})
            self.assertNotIn(
                "--auto", [a for c in run.call_args_list for a in c.args[0]]
            )

    def test_an_already_open_bump_still_unknown_says_so(self) -> None:
        open_pr = {
            "number": 9,
            "body": "<!-- version-bump-targets: t -->",
            "mergeable": "UNKNOWN",
        }
        pin = {"branch": "b", "name": "n", "targets": "t"}
        with (
            mock.patch.object(bump, "own_prs", return_value=[open_pr]),
            mock.patch.object(
                bump, "branch_tip", return_value={"sha": "a" * 40, "date": "x"}
            ),
            mock.patch.object(bump, "arm_auto_merge"),
        ):
            bump.publish_bump(pin, [], Path(), "o/r", "base", "app", "u", {}, "main")
        self.assertEqual(pin["outcome"], "already-open")
        self.assertEqual(
            pin["detail"], f"mergeable still UNKNOWN after {bump.MERGEABLE_TRIES} reads"
        )


if __name__ == "__main__":
    unittest.main()
