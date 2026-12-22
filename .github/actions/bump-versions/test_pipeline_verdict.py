"""Tests for automation pull-request review verdict recognition in bump-versions."""

from __future__ import annotations

import datetime as dt
import json
import subprocess
import sys
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bump
import runtime

DISARMED = subprocess.CompletedProcess([], 0, "", "")


def build_pipeline_verdict(sha: str, fields: dict[str, Any] | None = None) -> str:
    opts = {
        "outcome": "pass",
        "code": "pass",
        "code_findings": 0,
        "code_prov": "none",
        "security": "pass",
        "security_findings": 0,
        "security_prov": "none",
        "prefix": "",
        "extra_body": "",
        **(fields or {}),
    }
    body = (
        f"{opts['prefix']}<!-- automation-review-pull-request -->\n"
        f"<!-- automation-review-pull-request:v1 sha={sha} outcome={opts['outcome']} "
        f"code={opts['code']} code_findings={opts['code_findings']} "
        f"code_provenance={opts['code_prov']} security={opts['security']} "
        f"security_findings={opts['security_findings']} "
        f"security_provenance={opts['security_prov']} -->\n"
        f"### Review Pull Request: ✅ `{opts['outcome']}` (`{sha[:7]}`)\n"
        f"{opts['extra_body']}"
    )
    return json.dumps(body) + "\n"


def make_fake_run(comments: str) -> Callable[..., str]:
    def fake_run(args: list[str], **_: Any) -> str:
        return comments if "--paginate" in args else ""

    return fake_run


class ReviewPullRequestVerdictGateTest(unittest.TestCase):
    """Auto-merge arms on a review-pull-request verdict only when both AI lanes pass clean."""

    def test_pipeline_verdict_arms_only_when_clean(self) -> None:
        sha, old_sha = "c" * 40, "d" * 40
        cases = {
            "clean pipeline pass": (build_pipeline_verdict(sha), None),
            "codex fallback clean pass": (
                build_pipeline_verdict(
                    sha,
                    {"code_prov": "codex-fallback", "security_prov": "codex-fallback"},
                ),
                None,
            ),
            "non-blocking code warning finding on pass": (
                build_pipeline_verdict(
                    sha,
                    {
                        "code_findings": 1,
                        "extra_body": "- [warning] tools.yaml:12 advisory note\n",
                    },
                ),
                None,
            ),
            "blocking error finding in body": (
                build_pipeline_verdict(
                    sha,
                    {
                        "code_findings": 1,
                        "extra_body": "- [error] tools.yaml:12 blocking issue\n",
                    },
                ),
                "claude-review and claude-security-review",
            ),
            "unknown code findings count": (
                build_pipeline_verdict(sha, {"code_findings": "unknown"}),
                "claude-review",
            ),
            "code review failed": (
                build_pipeline_verdict(sha, {"code": "fail"}),
                "claude-review",
            ),
            "security skipped": (
                build_pipeline_verdict(sha, {"security": "skip"}),
                "claude-security-review",
            ),
            "degraded deterministic mode": (
                build_pipeline_verdict(sha, {"code_prov": "degraded-deterministic"}),
                "claude-review",
            ),
            "automation-off deterministic mode": (
                build_pipeline_verdict(
                    sha, {"security_prov": "automation-off-deterministic"}
                ),
                "claude-security-review",
            ),
            "pipeline hold": (
                build_pipeline_verdict(sha, {"outcome": "hold"}),
                "claude-review and claude-security-review",
            ),
            "older head sha": (
                build_pipeline_verdict(old_sha),
                "claude-review and claude-security-review",
            ),
            "quoted marker": (
                build_pipeline_verdict(sha, {"prefix": "quoted "}),
                "claude-review and claude-security-review",
            ),
        }
        marker = "<!-- version-bump-targets: t -->"
        open_pr = {"number": 11, "body": marker, "mergeable": "MERGEABLE"}
        tip = {
            "sha": sha,
            "date": (dt.datetime.now(dt.UTC) - dt.timedelta(days=1)).isoformat(),
        }
        rows = [{"tool": "x", "current": "1.0.0", "target": "1.0.1"}]
        for name, (comments, waiting) in cases.items():
            with (
                self.subTest(name),
                mock.patch.object(bump, "own_prs", return_value=[open_pr]),
                mock.patch.object(bump, "branch_tip", return_value=tip),
                mock.patch.object(
                    runtime, "run", side_effect=make_fake_run(comments)
                ) as run,
                mock.patch.object(runtime, "run_raw", return_value=DISARMED),
            ):
                pin = {"branch": "b", "name": "n", "targets": "t"}
                bump.publish_bump(
                    pin, rows, Path(), "o/r", "base", "app", "u", {}, "main"
                )
                armed = [c.args[0] for c in run.call_args_list if "--auto" in c.args[0]]
                expected_armed = (
                    [
                        [
                            *["gh", "pr", "merge", "11", "-R", "o/r"],
                            *["--auto", "--squash", "--match-head-commit", sha],
                        ]
                    ]
                    if waiting is None
                    else []
                )
                expected_detail = (
                    None if waiting is None else f"waits for {waiting} on {sha[:12]}"
                )
                self.assertEqual(armed, expected_armed)
                self.assertEqual(pin["autoMerge"], waiting is None)
                self.assertEqual(pin.get("detail"), expected_detail)


if __name__ == "__main__":
    unittest.main()
