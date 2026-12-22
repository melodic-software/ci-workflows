"""Unit tests for the version-bump publish step: its guards and the path from bump to pull request."""

from __future__ import annotations

import contextlib
import datetime as dt
import io
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import publish
import runtime
from test_bump import DISARMED, NOW, bump, init_temp_git_repo
from test_helpers import (
    make_publish_fake_run,
    make_publish_fake_run_raw,
)


class PublishGuardTest(unittest.TestCase):
    def setUp(self) -> None:
        lanes = mock.patch.object(bump, "unreviewed_lanes", return_value=[])
        lanes.start()
        self.addCleanup(lanes.stop)

    def test_own_prs_reads_again_while_mergeable_is_unknown(self) -> None:
        def pr(state: str) -> dict[str, Any]:
            return {
                "number": 7,
                "mergeable": state,
                "author": {"login": "app/melodic-ai"},
            }

        reads = [[pr("UNKNOWN")], [pr("UNKNOWN")], [pr("CONFLICTING")]]
        with (
            mock.patch.object(bump, "bot_prs", side_effect=reads) as listed,
            mock.patch.object(bump.time, "sleep") as slept,
        ):
            self.assertEqual(
                bump.own_prs("b", "o/r", "melodic-ai")[0]["mergeable"], "CONFLICTING"
            )
        self.assertEqual(listed.call_count, 3)
        self.assertEqual(slept.call_count, 2)
        stuck = [[pr("UNKNOWN")]] * bump.MERGEABLE_TRIES
        with (
            mock.patch.object(bump, "bot_prs", side_effect=stuck) as listed,
            mock.patch.object(bump.time, "sleep"),
        ):
            self.assertEqual(
                bump.own_prs("b", "o/r", "melodic-ai")[0]["mergeable"], "UNKNOWN"
            )
        self.assertEqual(listed.call_count, bump.MERGEABLE_TRIES)

    def test_bot_prs_drops_forks_and_humans(self) -> None:
        prs = [
            {"number": 1, "isCrossRepository": True, "author": {"is_bot": True}},
            {"number": 2, "isCrossRepository": False, "author": {"is_bot": False}},
            {
                "number": 3,
                "isCrossRepository": False,
                "author": {"is_bot": True, "login": "app/melodic-ai"},
            },
            {
                "number": 4,
                "isCrossRepository": False,
                "author": {"is_bot": True, "login": "app/dependabot"},
            },
        ]
        with mock.patch.object(runtime, "run", return_value=json.dumps(prs)):
            self.assertEqual([p["number"] for p in bump.bot_prs("b")], [3, 4])
            own = bump.own_prs("b", "o/r", "melodic-ai")
            self.assertEqual([p["number"] for p in own], [3])

    def test_tag_source_waits_for_cooldown_from_bot_commit(self) -> None:
        recent = (dt.datetime.now(dt.UTC) - dt.timedelta(days=1)).isoformat()
        old = (dt.datetime.now(dt.UTC) - dt.timedelta(days=4)).isoformat()
        row = {"pr": 9, "tagCooldown": 3}
        with (
            mock.patch.object(runtime, "run") as run,
            mock.patch.object(runtime, "run_raw", return_value=DISARMED) as run_raw,
        ):
            bump.arm_auto_merge(row, [], "o/r", {"sha": "a" * 40, "date": recent})
            run.assert_not_called()
            self.assertIn("--disable-auto", run_raw.call_args.args[0])
            self.assertFalse(row["autoMerge"])
            bump.arm_auto_merge(row, [], "o/r", {"sha": "a" * 40, "date": old})
            run.assert_called_once()
            self.assertTrue(row["autoMerge"])

    def test_author_dated_sources_wait_from_first_sighting(self) -> None:
        rows = [
            {"sourceType": "goproxy", "targetCooldown": 3},
            {"sourceType": "github-tag", "targetCooldown": 7},
            {"sourceType": "npm", "targetCooldown": 9},
            {"sourceType": "winget-pkgs", "targetCooldown": 9},
        ]
        self.assertEqual(bump.tag_cooldown(rows), 7)
        self.assertEqual(bump.tag_cooldown(rows[:1]), 3)
        self.assertEqual(bump.tag_cooldown(rows[2:]), 0)

    def test_disarm_accepts_a_failure_only_where_no_arm_exists(self) -> None:
        failed = mock.Mock(returncode=1, stderr="GraphQL: something went wrong")
        with (
            mock.patch.object(runtime, "run_raw", return_value=failed),
            mock.patch.object(runtime, "run", return_value="false\n") as run,
        ):
            bump.disarm_auto_merge(9, "o/r")
        self.assertIn("autoMergeRequest", run.call_args.args[0])
        with (
            mock.patch.object(runtime, "run_raw", return_value=failed),
            mock.patch.object(runtime, "run", return_value="true\n"),
            self.assertRaisesRegex(
                bump.BumpError, "could not disable auto-merge on #9"
            ),
        ):
            bump.disarm_auto_merge(9, "o/r")

    def test_release_source_arms_at_once(self) -> None:
        row = {"pr": 9, "tagCooldown": 0}
        now = dt.datetime.now(dt.UTC).isoformat()
        with mock.patch.object(runtime, "run") as run:
            bump.arm_auto_merge(row, [], "o/r", {"sha": "a" * 40, "date": now})
            run.assert_called_once()
            self.assertIn("--auto", run.call_args.args[0])
        self.assertTrue(row["autoMerge"])

    def test_a_group_with_a_failed_tool_is_not_armed(self) -> None:
        row = {"pr": 9, "tagCooldown": 0, "failedTools": ["shfmt"]}
        now = dt.datetime.now(dt.UTC).isoformat()
        with (
            mock.patch.object(runtime, "run") as run,
            mock.patch.object(runtime, "run_raw", return_value=DISARMED) as run_raw,
        ):
            bump.arm_auto_merge(row, [], "o/r", {"sha": "a" * 40, "date": now})
            run.assert_not_called()
            self.assertIn("--disable-auto", run_raw.call_args.args[0])
        self.assertFalse(row["autoMerge"])
        self.assertEqual(
            row["detail"], "shfmt failed in this run; waits for the whole group"
        )

    def test_failed_in_group_names_only_that_bumps_failed_tools(self) -> None:
        results = {
            "tools": [
                {"tool": "shfmt", "bump": "shfmt", "outcome": "failed"},
                {
                    "tool": "shfmt-bash-convention",
                    "bump": "shfmt",
                    "outcome": "prepared",
                },
                {"tool": "typos", "bump": "typos", "outcome": "failed"},
                {"tool": "ruff", "bump": "ruff", "outcome": "deferred"},
            ]
        }
        self.assertEqual(publish.failed_in_group(results, "shfmt"), ["shfmt"])
        self.assertEqual(publish.failed_in_group(results, "ruff"), [])

    def test_failed_in_group_holds_a_split_bump_for_its_groups_failures(self) -> None:
        results = {
            "tools": [
                {
                    "tool": "shfmt",
                    "bump": "shfmt",
                    "group": "shfmt",
                    "outcome": "failed",
                },
                {
                    "tool": "shfmt-bash-convention",
                    "bump": "shfmt-bash-convention",
                    "group": "shfmt",
                    "outcome": "prepared",
                },
            ]
        }
        self.assertEqual(
            publish.failed_in_group(results, "shfmt-bash-convention"), ["shfmt"]
        )

    def test_a_minor_move_below_one_is_armed(self) -> None:
        row = {"pr": 9, "tagCooldown": 0}
        rows = [{"current": "0.24.2", "target": "0.25.0"}]
        now = dt.datetime.now(dt.UTC).isoformat()
        with mock.patch.object(runtime, "run") as run:
            bump.arm_auto_merge(row, rows, "o/r", {"sha": "a" * 40, "date": now})
            run.assert_called_once()
            self.assertIn("--auto", run.call_args.args[0])
        self.assertTrue(row["autoMerge"])


class PublishPathTest(unittest.TestCase):
    """Covers branch_tip, signed_commit, update_ref, close_stale and end-to-end publish."""

    def test_branch_tip_reads_bot_commit_handles_404_and_rejects_foreign_commits(
        self,
    ) -> None:
        bot_commit = {
            "sha": "a" * 40,
            "author": {"login": "melodic-ai[bot]"},
            "commit": {
                "committer": {
                    "email": "noreply@github.com",
                    "date": "2026-11-01T00:00:00Z",
                }
            },
        }
        ok = mock.Mock(returncode=0, stdout=json.dumps(bot_commit), stderr="")
        with mock.patch.object(runtime, "run_raw", return_value=ok) as run_raw:
            tip = bump.branch_tip("o/r", "version-bump/jq", "melodic-ai[bot]")
        self.assertEqual(tip, {"sha": "a" * 40, "date": "2026-11-01T00:00:00Z"})
        self.assertEqual(
            run_raw.call_args.args[0],
            ["gh", "api", "repos/o/r/branches/version-bump/jq", "--jq", ".commit"],
        )

        missing = mock.Mock(
            returncode=1, stdout="", stderr="gh: Branch not found (HTTP 404)"
        )
        with mock.patch.object(runtime, "run_raw", return_value=missing):
            self.assertIsNone(
                bump.branch_tip("o/r", "version-bump/jq", "melodic-ai[bot]")
            )

        server_err = mock.Mock(
            returncode=1, stdout="", stderr="gh: Internal Server Error (HTTP 500)"
        )
        with (
            mock.patch.object(runtime, "run_raw", return_value=server_err),
            self.assertRaisesRegex(bump.BumpError, "could not read version-bump/jq"),
        ):
            bump.branch_tip("o/r", "version-bump/jq", "melodic-ai[bot]")

        foreign_author = {**bot_commit, "author": {"login": "someone-else"}}
        with (
            mock.patch.object(
                runtime,
                "run_raw",
                return_value=mock.Mock(
                    returncode=0, stdout=json.dumps(foreign_author), stderr=""
                ),
            ),
            self.assertRaisesRegex(bump.BumpError, "not made by melodic-ai\\[bot\\]"),
        ):
            bump.branch_tip("o/r", "version-bump/jq", "melodic-ai[bot]")

        wrong_signer = {
            **bot_commit,
            "commit": {
                "committer": {
                    "email": "human@example.test",
                    "date": "2026-11-01T00:00:00Z",
                }
            },
        }
        with (
            mock.patch.object(
                runtime,
                "run_raw",
                return_value=mock.Mock(
                    returncode=0, stdout=json.dumps(wrong_signer), stderr=""
                ),
            ),
            self.assertRaisesRegex(bump.BumpError, "not made by melodic-ai\\[bot\\]"),
        ):
            bump.branch_tip("o/r", "version-bump/jq", "melodic-ai[bot]")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_signed_commit_creates_verified_commit_matching_local_tree(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = Path(tmp) / "repo"
            repo_dir.mkdir()
            base = init_temp_git_repo(repo_dir, {"pins.yaml": b'version: "1.0.0"\n'})
            out = Path(tmp) / "out"
            prepared = out / "bumps" / "jq" / "files"
            prepared.mkdir(parents=True)
            (prepared / "0").write_bytes(b'version: "1.1.0"\n')

            real_run = runtime.run
            gh_calls: list[tuple[list[str], dict[str, Any]]] = []
            created_sha = "c" * 40
            created_date = "2026-11-02T12:00:00Z"

            def fake_run(args: list[str], **kwargs: Any) -> str:
                if args[0] != "gh":
                    return real_run(args, **kwargs)
                payload = json.loads(kwargs["input_text"])
                gh_calls.append((args, payload))
                if args[2] == "repos/o/r/git/trees":
                    expected_tree = real_run(
                        ["git", "write-tree"],
                        env={"GIT_INDEX_FILE": str(out / "bumps" / "jq" / "index")},
                    ).strip()
                    return json.dumps({"sha": expected_tree})
                if args[2] == "repos/o/r/git/commits":
                    return json.dumps(
                        {
                            "sha": created_sha,
                            "verification": {"verified": True},
                            "committer": {
                                "email": "noreply@github.com",
                                "date": created_date,
                            },
                        }
                    )
                raise AssertionError(f"unexpected gh call: {args}")

            prev = Path.cwd()
            os.chdir(repo_dir)
            self.addCleanup(os.chdir, prev)
            with mock.patch.object(runtime, "run", side_effect=fake_run):
                commit = bump.signed_commit(
                    {"name": "jq", "paths": ["pins.yaml"]},
                    out,
                    "o/r",
                    base,
                    "chore(deps): bump jq to 1.1.0",
                    ".github/version-bump/policy.yaml",
                )

            self.assertEqual(commit, {"sha": created_sha, "date": created_date})
            self.assertEqual(
                [c[0][2] for c in gh_calls],
                ["repos/o/r/git/trees", "repos/o/r/git/commits"],
            )
            tree_payload = gh_calls[0][1]
            self.assertEqual(
                tree_payload["tree"],
                [
                    {
                        "path": "pins.yaml",
                        "mode": "100644",
                        "type": "blob",
                        "content": 'version: "1.1.0"\n',
                    }
                ],
            )
            commit_payload = gh_calls[1][1]
            self.assertEqual(commit_payload["parents"], [base])
            self.assertIn("chore(deps): bump jq to 1.1.0", commit_payload["message"])
            self.assertIn(".github/version-bump/policy.yaml", commit_payload["message"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_signed_commit_rejects_tree_mismatch_and_unsigned_commit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = Path(tmp) / "repo"
            repo_dir.mkdir()
            base = init_temp_git_repo(repo_dir, {"pins.yaml": b'version: "1.0.0"\n'})
            out = Path(tmp) / "out"
            prepared = out / "bumps" / "jq" / "files"
            prepared.mkdir(parents=True)
            (prepared / "0").write_bytes(b'version: "1.1.0"\n')
            real_run = runtime.run

            prev = Path.cwd()
            os.chdir(repo_dir)
            self.addCleanup(os.chdir, prev)

            def bad_tree(args: list[str], **kwargs: Any) -> str:
                if args[0] != "gh":
                    return real_run(args, **kwargs)
                if args[2] == "repos/o/r/git/trees":
                    return json.dumps({"sha": "0" * 40})
                raise AssertionError("commit must not be created after a tree mismatch")

            with (
                mock.patch.object(runtime, "run", side_effect=bad_tree),
                self.assertRaisesRegex(bump.BumpError, "differs from the local tree"),
            ):
                bump.signed_commit(
                    {"name": "jq", "paths": ["pins.yaml"]}, out, "o/r", base, "t", "p"
                )

            def unsigned_commit(args: list[str], **kwargs: Any) -> str:
                if args[0] != "gh":
                    return real_run(args, **kwargs)
                if args[2] == "repos/o/r/git/trees":
                    expected = real_run(
                        ["git", "write-tree"],
                        env={"GIT_INDEX_FILE": str(out / "bumps" / "jq" / "index")},
                    ).strip()
                    return json.dumps({"sha": expected})
                return json.dumps(
                    {
                        "sha": "d" * 40,
                        "verification": {"verified": False},
                        "committer": {
                            "email": "noreply@github.com",
                            "date": "2026-11-02T12:00:00Z",
                        },
                    }
                )

            with (
                mock.patch.object(runtime, "run", side_effect=unsigned_commit),
                self.assertRaisesRegex(
                    bump.BumpError, "unsigned or not committed by GitHub"
                ),
            ):
                bump.signed_commit(
                    {"name": "jq", "paths": ["pins.yaml"]}, out, "o/r", base, "t", "p"
                )

    def test_update_ref_sends_graphql_mutation_with_expected_oids(self) -> None:
        with mock.patch.object(
            runtime, "run", side_effect=["R_kgDO123\n", "{}"]
        ) as run:
            bump.update_ref("o/r", "version-bump/jq", "0" * 40, "c" * 40)
        self.assertEqual(run.call_count, 2)
        self.assertEqual(
            run.call_args_list[0].args[0],
            ["gh", "api", "repos/o/r", "--jq", ".node_id"],
        )
        gql = run.call_args_list[1].args[0]
        self.assertEqual(gql[:3], ["gh", "api", "graphql"])
        self.assertIn("repo=R_kgDO123", gql)
        self.assertIn("name=refs/heads/version-bump/jq", gql)
        self.assertIn(f"before={'0' * 40}", gql)
        self.assertIn(f"after={'c' * 40}", gql)

    def test_close_stale_closes_bots_pr_and_rejects_non_bot_pr_or_foreign_branch(
        self,
    ) -> None:
        stale = {"branch": "version-bump/jq", "stalePr": 42}
        with (
            mock.patch.object(
                bump, "branch_tip", return_value={"sha": "a" * 40, "date": "d"}
            ) as tip,
            mock.patch.object(bump, "own_prs", return_value=[{"number": 42}]),
            mock.patch.object(runtime, "run") as run,
        ):
            bump.close_stale(stale, "o/r", "melodic-ai")
        tip.assert_called_once_with("o/r", "version-bump/jq", "melodic-ai[bot]")
        self.assertEqual(stale["outcome"], "stale-pr-closed")
        self.assertEqual(stale["pr"], 42)
        close_args = run.call_args.args[0]
        self.assertEqual(close_args[:5], ["gh", "pr", "close", "42", "-R"])
        self.assertIn("--delete-branch", close_args)

        not_mine = {"branch": "version-bump/jq", "stalePr": 99}
        with (
            mock.patch.object(
                bump, "branch_tip", return_value={"sha": "a" * 40, "date": "d"}
            ),
            mock.patch.object(bump, "own_prs", return_value=[{"number": 42}]),
            mock.patch.object(runtime, "run") as run,
            self.assertRaisesRegex(
                bump.BumpError, "#99 is not this bot's pull request"
            ),
        ):
            bump.close_stale(not_mine, "o/r", "melodic-ai")
        run.assert_not_called()

        foreign = {"branch": "version-bump/jq", "stalePr": 42}
        with (
            mock.patch.object(
                bump, "branch_tip", side_effect=bump.BumpError("foreign commit")
            ),
            mock.patch.object(runtime, "run") as run,
            self.assertRaisesRegex(bump.BumpError, "foreign commit"),
        ):
            bump.close_stale(foreign, "o/r", "melodic-ai")
        run.assert_not_called()

    def test_publish_bump_opens_new_pr_and_updates_existing_pr(self) -> None:
        row = {
            "tool": "jq",
            "current": "1.8.1",
            "target": "1.8.2",
            "class": "third-party",
            "releaseUrl": "https://example.test/jq/1.8.2",
            "targetCooldown": 3,
            "verification": "verified",
            "edits": [{"path": ".jq.version", "old": "1.8.1", "new": "1.8.2"}],
        }
        results = {"policy": "policy.yaml", "prNotes": ["note 1"]}
        commit = {"sha": "c" * 40, "date": NOW.isoformat()}

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            pin = {
                "name": "jq",
                "branch": "version-bump/jq",
                "targets": "jq=1.8.2",
                "paths": ["pins.yaml"],
            }
            with (
                mock.patch.object(bump, "own_prs", return_value=[]),
                mock.patch.object(bump, "branch_tip", return_value=None),
                mock.patch.object(bump, "signed_commit", return_value=commit) as sc,
                mock.patch.object(bump, "update_ref") as ur,
                mock.patch.object(bump, "arm_auto_merge") as arm,
                mock.patch.object(
                    runtime, "run", return_value="https://github.com/o/r/pull/17\n"
                ) as run,
            ):
                bump.publish_bump(
                    pin,
                    [row],
                    out,
                    "o/r",
                    "b" * 40,
                    "melodic-ai",
                    "https://run",
                    results,
                    "main",
                )
            sc.assert_called_once()
            ur.assert_called_once_with("o/r", "version-bump/jq", "0" * 40, "c" * 40)
            self.assertEqual(pin["outcome"], "pr-opened")
            self.assertEqual(pin["pr"], 17)
            self.assertEqual(run.call_args.args[0][:3], ["gh", "pr", "create"])
            self.assertIn("--head", run.call_args.args[0])
            self.assertIn("version-bump/jq", run.call_args.args[0])
            arm.assert_called_once_with(pin, [row], "o/r", commit)

            existing = {
                "number": 17,
                "body": "<!-- version-bump-targets: jq=1.8.1 -->",
                "mergeable": "MERGEABLE",
            }
            old_tip = {"sha": "e" * 40, "date": NOW.isoformat()}
            pin2 = {
                "name": "jq",
                "branch": "version-bump/jq",
                "targets": "jq=1.8.2",
                "paths": ["pins.yaml"],
            }
            with (
                mock.patch.object(bump, "own_prs", return_value=[existing]),
                mock.patch.object(bump, "branch_tip", return_value=old_tip),
                mock.patch.object(bump, "signed_commit", return_value=commit),
                mock.patch.object(bump, "update_ref") as ur,
                mock.patch.object(bump, "arm_auto_merge") as arm,
                mock.patch.object(runtime, "run", return_value="") as run,
                mock.patch.object(runtime, "run_raw", return_value=DISARMED),
            ):
                bump.publish_bump(
                    pin2,
                    [row],
                    out,
                    "o/r",
                    "b" * 40,
                    "melodic-ai",
                    "https://run",
                    results,
                    "main",
                )
            ur.assert_called_once_with("o/r", "version-bump/jq", "e" * 40, "c" * 40)
            self.assertEqual(pin2["outcome"], "pr-updated")
            self.assertEqual(pin2["pr"], 17)
            self.assertEqual(run.call_args.args[0][:4], ["gh", "pr", "edit", "17"])
            arm.assert_called_once_with(pin2, [row], "o/r", commit)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_main_publish_end_to_end_opens_bump_closes_stale_and_isolates_failure(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = Path(tmp) / "repo"
            repo_dir.mkdir()
            init_temp_git_repo(repo_dir, {"pins.yaml": b'version: "1.0.0"\n'})
            out = Path(tmp) / "out"
            prepared = out / "bumps" / "jq" / "files"
            prepared.mkdir(parents=True)
            (prepared / "0").write_bytes(b'version: "1.1.0"\n')

            results_doc = {
                "policy": "policy.yaml",
                "prNotes": [],
                "tools": [
                    {
                        "tool": "jq",
                        "bump": "jq",
                        "outcome": "prepared",
                        "current": "1.0.0",
                        "target": "1.1.0",
                        "class": "third-party",
                        "releaseUrl": "https://example.test/jq/1.1.0",
                        "targetCooldown": 3,
                        "verification": "ok",
                        "edits": [{"path": ".version", "old": "1.0.0", "new": "1.1.0"}],
                    },
                    {
                        "tool": "jq-convention",
                        "bump": "jq",
                        "group": "jq",
                        "outcome": "failed",
                        "detail": "BumpError: registry",
                    },
                ],
                "bumps": [
                    {
                        "name": "jq",
                        "branch": "version-bump/jq",
                        "targets": "jq=1.1.0",
                        "paths": ["pins.yaml"],
                        "outcome": "prepared",
                    },
                    {
                        "name": "old",
                        "branch": "version-bump/old",
                        "stalePr": 8,
                        "outcome": "stale-pr",
                    },
                    {
                        "name": "broken",
                        "branch": "version-bump/broken",
                        "stalePr": 9,
                        "outcome": "stale-pr",
                    },
                ],
            }
            (out / "results.json").write_text(json.dumps(results_doc), encoding="utf-8")

            commit_sha = "f" * 40
            fresh_stamp = dt.datetime.now(dt.UTC).isoformat()
            fake_run = make_publish_fake_run(out, commit_sha, fresh_stamp, runtime.run)
            fake_run_raw = make_publish_fake_run_raw(
                fresh_stamp, runtime.run_raw, DISARMED
            )

            prev = Path.cwd()
            os.chdir(repo_dir)
            self.addCleanup(os.chdir, prev)
            with (
                mock.patch.dict(
                    os.environ, {"GITHUB_REPOSITORY": "o/r", "RUN_URL": "https://run"}
                ),
                mock.patch.object(runtime, "run", side_effect=fake_run),
                mock.patch.object(runtime, "run_raw", side_effect=fake_run_raw),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                code = bump.main(
                    ["publish", "--out", str(out), "--app-slug", "melodic-ai"]
                )

            self.assertEqual(code, 0)
            saved = json.loads((out / "results.json").read_text(encoding="utf-8"))
            by_name = {b["name"]: b for b in saved["bumps"]}
            self.assertEqual(by_name["jq"]["outcome"], "pr-opened")
            self.assertEqual(by_name["jq"]["pr"], 21)
            self.assertFalse(by_name["jq"]["autoMerge"])
            self.assertEqual(by_name["jq"]["failedTools"], ["jq-convention"])
            self.assertEqual(by_name["old"]["outcome"], "stale-pr-closed")
            self.assertEqual(by_name["old"]["pr"], 8)
            self.assertEqual(by_name["broken"]["outcome"], "failed")
            self.assertIn(
                "#9 is not this bot's pull request", by_name["broken"]["detail"]
            )
            self.assertEqual(saved["tools"][0]["outcome"], "pr-opened")
            self.assertEqual(saved["tools"][0]["pr"], 21)

    def test_publish_bump_rebuilds_only_when_behind_base_with_failed_ci(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            rows = [
                {
                    "tool": "jq",
                    "class": "third-party",
                    "trustTier": "ecosystem",
                    "current": "1.7.0",
                    "target": "1.7.1",
                    "releaseUrl": "https://example.invalid/jq/1.7.1",
                    "targetCooldown": 3,
                    "edits": [{"path": ".packages.jq", "old": "1.7.0", "new": "1.7.1"}],
                    "verification": "sha256 verified",
                    "outcome": "ready",
                }
            ]
            base_sha = "b" * 40
            old_base = "a" * 40
            tip_sha = "c" * 40
            new_sha = "d" * 40

            def run_case(parent_sha: str, ci_failed: bool) -> dict[str, Any]:
                bump_doc: dict[str, Any] = {
                    "name": "jq",
                    "branch": "version-bump/jq",
                    "targets": "jq=1.7.1",
                    "paths": [".chezmoidata/packages.yaml"],
                    "tools": ["jq"],
                }
                pr = {
                    "number": 42,
                    "mergeable": "MERGEABLE",
                    "body": "<!-- version-bump-targets: jq=1.7.1 -->",
                    "author": {"login": "app/melodic-ai"},
                }
                hooks = publish.PublishHooks(
                    own_prs=lambda *_a: [pr],
                    branch_tip=lambda *_a: {
                        "sha": tip_sha,
                        "date": "2026-12-20T00:00:00Z",
                        "parent": parent_sha,
                    },
                    signed_commit=lambda *_a: {
                        "sha": new_sha,
                        "date": "2026-12-20T01:00:00Z",
                    },
                    update_ref=lambda *_a: None,
                    arm_auto_merge=lambda *_a: None,
                    ci_status_failed=lambda *_a: ci_failed,
                )
                ctx = publish.PublishContext(
                    out=out,
                    repo="o/r",
                    base=base_sha,
                    app_slug="melodic-ai",
                    workflow_url="https://run",
                    results={"policy": "policy.yaml", "prNotes": []},
                    base_branch="main",
                    hooks=hooks,
                )
                with (
                    mock.patch.object(publish.github_pr, "disarm_auto_merge"),
                    mock.patch.object(runtime, "run", return_value=""),
                ):
                    publish.publish_bump(bump_doc, rows, ctx)
                return bump_doc

            rebuilt = run_case(old_base, True)
            self.assertEqual(rebuilt["outcome"], "pr-updated")

            same_base_failed = run_case(base_sha, True)
            self.assertEqual(same_base_failed["outcome"], "already-open")

            behind_green = run_case(old_base, False)
            self.assertEqual(behind_green["outcome"], "already-open")

    def test_publish_bump_recreates_branch_when_repo_restricts_branch_updates(
        self,
    ) -> None:
        row = {
            "tool": "jq",
            "current": "1.8.1",
            "target": "1.8.2",
            "class": "third-party",
            "releaseUrl": "https://example.test/jq/1.8.2",
            "targetCooldown": 3,
            "verification": "verified",
            "edits": [{"path": ".jq.version", "old": "1.8.1", "new": "1.8.2"}],
        }
        old_tip = {"sha": "e" * 40, "date": NOW.isoformat()}
        commit = {"sha": "c" * 40, "date": NOW.isoformat()}
        existing = {
            "number": 17,
            "body": "<!-- version-bump-targets: jq=1.8.1 -->",
            "mergeable": "MERGEABLE",
        }
        events: list[str] = []

        def flaky_update(_repo: str, _branch: str, before: str, after: str) -> None:
            events.append(f"update:{before[:8]}->{after[:8]}")
            if before != "0" * 40:
                raise runtime.BumpError(
                    "GraphQL: Repository rule violations found (HTTP 422)"
                )

        def fake_delete(repo: str, branch: str) -> None:
            events.append(f"delete:{repo}:{branch}")

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            pin: dict[str, Any] = {
                "name": "jq",
                "branch": "version-bump/jq",
                "targets": "jq=1.8.2",
                "paths": ["pins.yaml"],
            }
            hooks = publish.PublishHooks(
                own_prs=lambda *_: [existing],
                branch_tip=lambda *_: old_tip,
                signed_commit=lambda *_: commit,
                update_ref=flaky_update,
                delete_ref=fake_delete,
                branch_restricts_updates=lambda *_: True,
                arm_auto_merge=lambda *_: events.append("arm"),
            )
            ctx = publish.PublishContext(
                out=out,
                repo="o/r",
                base="b" * 40,
                app_slug="melodic-ai",
                workflow_url="https://run",
                results={"policy": "policy.yaml", "prNotes": []},
                base_branch="main",
                hooks=hooks,
            )
            with (
                mock.patch.object(
                    publish.github_pr,
                    "disarm_auto_merge",
                    side_effect=lambda *_: events.append("disarm"),
                ),
                mock.patch.object(
                    runtime,
                    "run_raw",
                    return_value=mock.Mock(returncode=0, stdout="CLOSED\n", stderr=""),
                ),
                mock.patch.object(
                    runtime,
                    "run",
                    return_value="https://github.com/o/r/pull/99\n",
                ) as run,
            ):
                publish.publish_bump(pin, [row], ctx)

        self.assertEqual(
            events,
            [
                "disarm",
                f"update:{'e' * 8}->{'c' * 8}",
                "delete:o/r:version-bump/jq",
                f"update:{'0' * 8}->{'c' * 8}",
                "arm",
            ],
        )
        self.assertEqual(pin["outcome"], "pr-opened")
        self.assertEqual(pin["pr"], 99)
        self.assertEqual(pin["replacedPr"], 17)
        self.assertEqual(run.call_args.args[0][:3], ["gh", "pr", "create"])

    def test_publish_bump_does_not_delete_branch_on_unrelated_update_error(
        self,
    ) -> None:
        row = {
            "tool": "jq",
            "current": "1.8.1",
            "target": "1.8.2",
            "class": "third-party",
            "releaseUrl": "https://example.test/jq/1.8.2",
            "targetCooldown": 3,
            "verification": "verified",
            "edits": [{"path": ".jq.version", "old": "1.8.1", "new": "1.8.2"}],
        }
        delete_mock = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp:
            hooks = publish.PublishHooks(
                own_prs=lambda *_: [],
                branch_tip=lambda *_: {"sha": "e" * 40, "date": NOW.isoformat()},
                signed_commit=lambda *_: {"sha": "c" * 40, "date": NOW.isoformat()},
                update_ref=mock.Mock(
                    side_effect=runtime.BumpError("transient HTTP 500")
                ),
                delete_ref=delete_mock,
                branch_restricts_updates=lambda *_: False,
            )
            ctx = publish.PublishContext(
                out=Path(tmp),
                repo="o/r",
                base="b" * 40,
                app_slug="melodic-ai",
                workflow_url="https://run",
                results={"policy": "policy.yaml", "prNotes": []},
                base_branch="main",
                hooks=hooks,
            )
            with self.assertRaisesRegex(runtime.BumpError, "transient HTTP 500"):
                publish.publish_bump(
                    {
                        "name": "jq",
                        "branch": "version-bump/jq",
                        "targets": "jq=1.8.2",
                        "paths": ["pins.yaml"],
                    },
                    [row],
                    ctx,
                )
        delete_mock.assert_not_called()

    def test_run_publish_enforces_max_prs_per_run_and_pr_delay_seconds(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            results_doc = {
                "policy": "policy.yaml",
                "prNotes": [],
                "tools": [
                    {"tool": "a", "bump": "a", "outcome": "prepared"},
                    {"tool": "b", "bump": "b", "outcome": "prepared"},
                    {"tool": "c", "bump": "c", "outcome": "prepared"},
                    {"tool": "d", "bump": "d", "outcome": "prepared"},
                ],
                "bumps": [
                    {"name": "a", "branch": "version-bump/a", "outcome": "prepared"},
                    {"name": "b", "branch": "version-bump/b", "outcome": "prepared"},
                    {"name": "c", "branch": "version-bump/c", "outcome": "prepared"},
                    {"name": "d", "branch": "version-bump/d", "outcome": "prepared"},
                ],
            }
            (out / "results.json").write_text(json.dumps(results_doc), encoding="utf-8")
            slept: list[float] = []
            outcomes = {
                "a": ("pr-opened", 101),
                "b": ("already-open", 102),
                "c": ("pr-updated", 103),
                "d": ("pr-opened", 104),
            }

            def fake_publish(
                bump_doc: dict[str, Any], _rows: list[dict[str, Any]], _pub: Any
            ) -> None:
                outcome, pr_num = outcomes[bump_doc["name"]]
                bump_doc["outcome"], bump_doc["pr"] = outcome, pr_num

            args = mock.Mock(
                out=str(out),
                app_slug="melodic-ai",
                max_prs_per_run=2,
                pr_delay_seconds=5.0,
            )
            with (
                mock.patch.dict(os.environ, {"GITHUB_REPOSITORY": "o/r"}),
                mock.patch.object(runtime, "run", return_value="a" * 40),
                mock.patch.object(
                    publish, "checked_out_default_branch", return_value="main"
                ),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                code = publish.run_publish(
                    args,
                    hooks=publish.PublishHooks(sleep=slept.append),
                    publish_fn=fake_publish,
                )

            self.assertEqual(code, 0)
            saved = json.loads((out / "results.json").read_text(encoding="utf-8"))
            by_name = {b["name"]: b for b in saved["bumps"]}
            self.assertEqual(by_name["a"]["outcome"], "pr-opened")
            self.assertEqual(by_name["b"]["outcome"], "already-open")
            self.assertEqual(by_name["c"]["outcome"], "pr-updated")
            self.assertEqual(by_name["d"]["outcome"], "rate-capped")
            self.assertIn("max-prs-per-run=2", by_name["d"]["detail"])
            self.assertEqual(slept, [5.0])
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(publish.github_pr.emit_summary(out), 0)


if __name__ == "__main__":
    unittest.main()
