from __future__ import annotations

import datetime as dt
import json
import pathlib
import subprocess
import tempfile
import unittest
from typing import Any
from unittest import mock

import github_pr
import policy as policy_mod
import resolve as resolve_mod
import runtime
import verify
from sources.base import Release

TOOL_ROW: dict[str, Any] = {
    "tool": "tool",
    "current": "1.2.2",
    "target": "1.2.3",
    "releaseUrl": "https://example.invalid/1.2.3",
    "class": "third-party",
    "targetCooldown": 3,
    "edits": [{"path": "f", "old": "1.2.2", "new": "1.2.3"}],
    "verification": "sums from checksums.txt",
}


def _make_automation_verdict_body(
    sha: str,
    *,
    code_findings: int | str = 0,
    code_provenance: str = "ai-review",
    security_provenance: str = "ai-review",
    notes: str = "",
) -> str:
    return (
        "<!-- automation-review-pull-request -->\n"
        f"<!-- automation-review-pull-request:v1 sha={sha} outcome=pass "
        f"code=pass code_findings={code_findings} code_provenance={code_provenance} "
        "security=pass security_findings=0 "
        f"security_provenance={security_provenance} -->\n"
        f"### Review PR - clean\n{notes}"
    )


def _open_pr(number: int, sha: str, body: str) -> dict[str, Any]:
    return {
        "number": number,
        "state": "OPEN",
        "isCrossRepository": False,
        "headRefName": "version-bump/tool",
        "headRefOid": sha,
        "author": {"login": "app/melodic-release"},
        "body": body,
    }


def _arm_reviewed(
    pr: dict[str, Any],
    *,
    now: dt.datetime | None = None,
    merge_error: str = "",
) -> tuple[dict[str, Any], mock.Mock, mock.Mock]:
    merged = subprocess.CompletedProcess([], int(bool(merge_error)), "", merge_error)
    with (
        mock.patch.object(runtime, "run", side_effect=[json.dumps(pr), ""]) as run,
        mock.patch.object(runtime, "run_raw", return_value=merged) as run_raw,
    ):
        result = github_pr.arm_reviewed_pr(
            pr["number"], "o/r", "melodic-release", check_lanes=lambda *_: [], now=now
        )
    return result, run, run_raw


class ReviewVerdictReadingTest(unittest.TestCase):
    SHA = "abc1234"

    def lane_clean(self, lane: str, body: str) -> bool:
        return github_pr._pipeline_verdict_lane_clean(lane, self.SHA, body)

    def test_accepts_canonical_automation_verdict_for_both_review_lanes(self) -> None:
        body = _make_automation_verdict_body(self.SHA)
        self.assertTrue(self.lane_clean("claude-review", body))
        self.assertTrue(self.lane_clean("claude-security-review", body))

    def test_rejects_automation_off_provenance(self) -> None:
        self.assertIn("automation-off-deterministic", github_pr.PRE_AI_PROVENANCES)
        off_body = _make_automation_verdict_body(
            self.SHA,
            code_provenance="automation-off-deterministic",
        )
        self.assertFalse(self.lane_clean("claude-review", off_body))
        self.assertTrue(self.lane_clean("claude-security-review", off_body))

    def test_rejects_mismatched_marker_and_meta_prefix(self) -> None:
        mismatched = _make_automation_verdict_body(self.SHA).replace(
            "automation-review-pull-request:v1", "legacy-pr-verdict:v1"
        )
        self.assertIn("legacy-pr-verdict:v1", mismatched)
        self.assertFalse(self.lane_clean("claude-review", mismatched))

    def test_accepts_non_blocking_warning_or_info_findings_on_pass(self) -> None:
        warning_body = _make_automation_verdict_body(
            self.SHA,
            code_findings=1,
            code_provenance="none",
            security_provenance="none",
            notes="- [info] .chezmoidata/uv-tools.yaml:17 minor advisory note\n",
        )
        self.assertTrue(self.lane_clean("claude-review", warning_body))
        self.assertTrue(self.lane_clean("claude-security-review", warning_body))

    def test_rejects_blocking_error_or_critical_finding_even_when_outcome_pass(
        self,
    ) -> None:
        for severity in ("error", "critical"):
            with self.subTest(severity=severity):
                blocking_body = _make_automation_verdict_body(
                    self.SHA,
                    code_findings=1,
                    code_provenance="none",
                    security_provenance="none",
                    notes=f"- [{severity}] app.py:12 must fix\n",
                )
                self.assertFalse(self.lane_clean("claude-review", blocking_body))

    def test_rejects_unknown_or_missing_findings_count(self) -> None:
        unknown_body = _make_automation_verdict_body(
            self.SHA,
            code_findings="unknown",
            code_provenance="codex-fallback",
            security_provenance="none",
        )
        self.assertFalse(self.lane_clean("claude-review", unknown_body))
        self.assertTrue(self.lane_clean("claude-security-review", unknown_body))


class TrustTierFastTrackTest(unittest.TestCase):
    def test_validate_trust_tiers_accepts_four_tiers_and_rejects_invalid(self) -> None:
        for tier in ("own", "platform", "ecosystem", "community"):
            policy_mod.validate_trust_tiers({"t": {"trustTier": tier}})
        with self.assertRaisesRegex(SystemExit, "invalid trustTier"):
            policy_mod.validate_trust_tiers({"t": {"trustTier": "untrusted"}})

    def test_is_major_gte_one_distinguishes_zero_minor_from_major(self) -> None:
        self.assertFalse(
            policy_mod.is_major_gte_one({"current": "0.15.0", "target": "0.16.0"})
        )
        self.assertFalse(
            policy_mod.is_major_gte_one({"current": "2.1.0", "target": "2.2.0"})
        )
        self.assertTrue(
            policy_mod.is_major_gte_one({"current": "0.9.0", "target": "1.0.0"})
        )
        self.assertTrue(
            policy_mod.is_major_gte_one({"current": "1.5.0", "target": "2.0.0"})
        )

    def test_arm_auto_merge_fast_tracks_verified_non_major_tiers_skipping_ai_review(
        self,
    ) -> None:
        sha = "a" * 40
        tip = {"sha": sha, "date": dt.datetime.now(dt.UTC).isoformat()}
        for tier in ("own", "platform", "ecosystem"):
            with self.subTest(tier=tier):
                bump = {"pr": 12, "failedTools": []}
                rows = [
                    {
                        "tool": "ruff",
                        "class": "third-party",
                        "trustTier": tier,
                        "current": "0.15.0",
                        "target": "0.16.0",
                        "cryptoVerified": True,
                    }
                ]
                lanes = mock.Mock(side_effect=AssertionError("should skip AI review"))
                armed = subprocess.CompletedProcess([], 0, "", "")
                with mock.patch.object(runtime, "run_raw", return_value=armed) as run:
                    github_pr.arm_auto_merge(bump, rows, "o/r", tip, check_lanes=lanes)
                lanes.assert_not_called()
                self.assertTrue(bump["autoMerge"])
                run.assert_called_once()
                self.assertIn("--auto", run.call_args.args[0])

    def test_arm_auto_merge_squash_merges_a_pull_request_that_is_already_clean(
        self,
    ) -> None:
        sha = "a" * 40
        tip = {"sha": sha, "date": dt.datetime.now(dt.UTC).isoformat()}
        merge = ["gh", "pr", "merge", "12", "-R", "o/r"]
        at_head = ["--squash", "--match-head-commit", sha]

        def run_raw(args: list[str]) -> subprocess.CompletedProcess[str]:
            clean = "GraphQL: Pull request Pull request is in clean status"
            refused = "--auto" in args
            return subprocess.CompletedProcess(args, int(refused), "", clean)

        with mock.patch.object(runtime.subprocess, "run") as spawned:
            spawned.side_effect = lambda args, **_: run_raw(args)
            bump = {"pr": 12, "failedTools": []}
            github_pr.arm_auto_merge(bump, [], "o/r", tip, check_lanes=lambda *_: [])
        self.assertEqual(
            [c.args[0] for c in spawned.call_args_list],
            [[*merge, "--auto", *at_head], [*merge, *at_head]],
        )
        self.assertTrue(bump["autoMerge"])

    def test_arm_auto_merge_keeps_ai_review_for_community_major_unverified_manifest_or_failed(
        self,
    ) -> None:
        sha = "b" * 40
        tip = {"sha": sha, "date": dt.datetime.now(dt.UTC).isoformat()}
        base_row = {
            "tool": "x",
            "class": "third-party",
            "trustTier": "ecosystem",
            "current": "1.2.0",
            "target": "1.3.0",
            "cryptoVerified": True,
        }
        cases = [
            ("community tier", {**base_row, "trustTier": "community"}, []),
            ("major >=1.0", {**base_row, "target": "2.0.0"}, []),
            (
                "major 0.x -> 1.0",
                {**base_row, "current": "0.9.0", "target": "1.0.0"},
                [],
            ),
            ("unverified", {**base_row, "cryptoVerified": False}, []),
            (
                "manifestChanges",
                {
                    **base_row,
                    "manifestChanges": [
                        {"field": "Installers", "old": "1", "new": "2"}
                    ],
                },
                [],
            ),
            ("failedTools", base_row, ["other"]),
        ]
        disarmed = subprocess.CompletedProcess([], 0, "", "")
        for label, row, failed in cases:
            with self.subTest(label=label):
                bump = {"pr": 15, "failedTools": failed}
                lanes = mock.Mock(return_value=["claude-review"])
                with mock.patch.object(runtime, "run_raw", return_value=disarmed):
                    github_pr.arm_auto_merge(bump, [row], "o/r", tip, check_lanes=lanes)
                lanes.assert_called_once_with(15, "o/r", sha)
                self.assertFalse(bump["autoMerge"])

    def test_arm_reviewed_pr_arms_or_squash_merges_clean_pr_and_rejects_ineligible(
        self,
    ) -> None:
        sha = "c" * 40
        base_pr = _open_pr(
            21, sha, "Summary\n<!-- version-bump-targets: tool=1.2.3 -->\n"
        )
        res, _, run_raw = _arm_reviewed(base_pr)
        self.assertEqual(res, {"armed": True, "pr": 21, "sha": sha})
        self.assertIn("--auto", run_raw.call_args.args[0])

        res, run, _ = _arm_reviewed(
            base_pr, merge_error="Pull request is in clean status"
        )
        self.assertTrue(res["armed"])
        self.assertIn("--squash", run.call_args_list[1].args[0])

        manifest_pr = {
            **base_pr,
            "body": f"{base_pr['body']}\n{github_pr.MANIFEST_CHANGE_BANNER}\n",
        }
        res, _, _ = _arm_reviewed(manifest_pr)
        self.assertFalse(res["armed"])
        self.assertIn("manifestChanges", res["reason"])

    def test_arm_reviewed_pr_holds_a_bump_whose_group_had_a_failed_tool(self) -> None:
        def event(failed: list[str]) -> tuple[dict[str, Any], mock.Mock]:
            bump = {"paths": ["f"], "targets": "tool=1.2.3", "failedTools": failed}
            body = github_pr.pr_body(bump, [TOOL_ROW], "u", "policy.yaml", [])
            result, _, run_raw = _arm_reviewed(_open_pr(23, "e" * 40, body))
            return result, run_raw

        held, run_raw = event(["other", "third"])
        self.assertFalse(held["armed"])
        self.assertIn("other, third failed", held["reason"])
        run_raw.assert_not_called()

        whole, run_raw = event([])
        self.assertTrue(whole["armed"])
        run_raw.assert_called_once()

    def test_sync_failed_tools_edits_the_body_only_when_the_hold_changes(self) -> None:
        plain = "## Summary\n\n<!-- version-bump-targets: tool=1.2.3 -->\n"
        held = f"{plain}<!-- version-bump-failed-tools: other -->\n"
        cases = (
            (plain, [], None),
            (held, ["other"], None),
            (plain, ["other"], held),
            (held, [], plain),
        )
        for body, failed, written in cases:
            with (
                self.subTest(body=body, failed=failed),
                mock.patch.object(runtime, "run", return_value="") as run,
            ):
                github_pr.sync_failed_tools({"number": 23, "body": body}, failed, "o/r")
                self.assertEqual(
                    run.call_args_list,
                    [
                        mock.call(
                            ["gh", "pr", "edit", "23", "-R", "o/r", "--body-file", "-"],
                            input_text=text,
                        )
                        for text in [written]
                        if text is not None
                    ],
                )

    def test_verifier_publisher_runs_checksums_eagerly_for_version_only_pins(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = pathlib.Path(tmp)
            sums_file = work / "pulumi-3.150.0-checksums.txt"
            sums_file.write_text(
                f"{'a' * 64}  pulumi-v3.150.0-linux-x64.tar.gz\n", encoding="utf-8"
            )
            tool = {
                "source": {"type": "github-release", "repo": "pulumi/pulumi"},
                "verify": {
                    "checksums": {
                        "asset": "pulumi-{version}-checksums.txt",
                        "algo": "sha256",
                    }
                },
            }
            rel = Release("3.150.0", "v3.150.0", dt.datetime.now(dt.UTC))
            verifier = verify.Verifier(tool, rel, work, {})
            with mock.patch.object(
                verifier, "download_asset", return_value=sums_file
            ) as dl:
                verifier.publisher()
            dl.assert_called_once_with("pulumi-3.150.0-checksums.txt")
            self.assertFalse(verifier.is_cryptographically_verified())

    def test_arm_reviewed_pr_respects_first_sighting_tag_cooldown(self) -> None:
        sha = "d" * 40
        now = dt.datetime(2026, 12, 20, 12, 0, tzinfo=dt.UTC)
        body = github_pr.pr_body(
            {"paths": ["f"], "targets": "tool=1.2.3", "tagCooldown": 3},
            [TOOL_ROW],
            "https://example.invalid/run",
            ".github/version-bump/policy.yaml",
            [],
        )
        self.assertIn("<!-- version-bump-tag-cooldown: 3 -->", body)

        def event(age_days: int) -> tuple[dict[str, Any], mock.Mock]:
            committed = (now - dt.timedelta(days=age_days)).isoformat()
            pr = {
                **_open_pr(22, sha, body),
                "commits": [{"oid": sha, "committedDate": committed}],
            }
            result, _, run_raw = _arm_reviewed(pr, now=now)
            return result, run_raw

        res, run_raw = event(1)
        self.assertFalse(res["armed"])
        self.assertIn("cooldown from first sighting", res["reason"])
        run_raw.assert_not_called()

        res, run_raw = event(4)
        self.assertTrue(res["armed"])
        self.assertIn("--auto", run_raw.call_args.args[0])

    def test_planned_edits_verifies_checksums_with_zero_fields_and_fails_closed_on_empty(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = pathlib.Path(tmp)
            pin_file = work / ".pulumi.version"
            pin_file.write_text("3.280.0\n", encoding="utf-8")
            tool = {
                "file": str(pin_file),
                "version": {"regex": r"^([0-9]+\.[0-9]+\.[0-9]+)$"},
                "source": {"type": "github-release", "repo": "pulumi/pulumi"},
                "verify": {
                    "checksums": {
                        "asset": "pulumi-{version}-checksums.txt",
                        "algo": "sha256",
                    }
                },
            }
            rel = Release("3.281.0", "v3.281.0", dt.datetime.now(dt.UTC))
            valid_sums = work / "pulumi-3.281.0-checksums.txt"
            valid_sums.write_text(
                f"{'b' * 64}  pulumi-v3.281.0-linux-x64.tar.gz\n", encoding="utf-8"
            )
            with mock.patch.object(
                verify.Verifier, "download_asset", return_value=valid_sums
            ) as dl:
                edits, note, crypto = resolve_mod._plan_with_verifier(
                    tool, rel, work, {}
                )
            dl.assert_called_once_with("pulumi-3.281.0-checksums.txt")
            self.assertEqual(len(edits), 1)
            self.assertFalse(crypto)
            self.assertIn("pulumi-3.281.0-checksums.txt", note)

            for label, bad_content in (
                ("empty", ""),
                ("malformed", "not-a-checksum-line\n"),
                (
                    "wrong-algo-length",
                    f"{'c' * 32}  pulumi-v3.281.0-linux-x64.tar.gz\n",
                ),
            ):
                with self.subTest(label=label):
                    bad_sums = work / f"bad-{label}.txt"
                    bad_sums.write_text(bad_content, encoding="utf-8")
                    with (
                        mock.patch.object(
                            verify.Verifier, "download_asset", return_value=bad_sums
                        ),
                        self.assertRaisesRegex(
                            runtime.BumpError, "contains no valid sha256 checksums"
                        ),
                    ):
                        resolve_mod._plan_with_verifier(tool, rel, work, {})


if __name__ == "__main__":
    unittest.main()
