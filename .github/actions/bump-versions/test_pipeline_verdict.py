from __future__ import annotations

import json
import unittest
from typing import Any

from test_helpers import publish_open_bump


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


class ReviewPullRequestVerdictGateTest(unittest.TestCase):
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
            "blocking critical finding in body": (
                build_pipeline_verdict(
                    sha,
                    {
                        "code_findings": 1,
                        "extra_body": "- [critical] tools.yaml:12 blocking issue\n",
                    },
                ),
                "claude-review and claude-security-review",
            ),
            "metadata written under another marker": (
                build_pipeline_verdict(sha).replace(
                    "automation-review-pull-request:v1", "legacy-pr-verdict:v1"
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
        rows = [{"tool": "x", "current": "1.0.0", "target": "1.0.1"}]
        for name, (comments, waiting) in cases.items():

            def fake_run(
                args: list[str], *, _comments: str = comments, **_: Any
            ) -> str:
                return _comments if "--paginate" in args else ""

            with self.subTest(name):
                pin, armed = publish_open_bump(11, sha, rows, fake_run)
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
