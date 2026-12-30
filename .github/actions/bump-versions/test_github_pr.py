from __future__ import annotations

import datetime as dt
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

import github_pr
import policy as policy_mod
import resolve as resolve_mod
import runtime
import verify
from sources.base import Release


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
