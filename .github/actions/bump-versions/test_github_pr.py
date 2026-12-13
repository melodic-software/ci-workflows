"""Tests for canonical automation-review-pull-request verdict dual-reading in github_pr."""

from __future__ import annotations

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import github_pr


def _make_automation_verdict_body(
    sha: str,
    *,
    code_provenance: str = "ai-review",
) -> str:
    return (
        "<!-- automation-review-pull-request -->\n"
        f"<!-- automation-review-pull-request:v1 sha={sha} outcome=pass "
        f"code=pass code_findings=0 code_provenance={code_provenance} "
        "security=pass security_findings=0 "
        "security_provenance=ai-review -->\n"
        "### Review PR - clean\n"
    )


class DualReadPipelineVerdictTest(unittest.TestCase):
    def test_accepts_canonical_automation_verdict_for_both_review_lanes(self) -> None:
        sha = "abc1234"
        body = _make_automation_verdict_body(sha)
        self.assertTrue(
            github_pr._pipeline_verdict_lane_clean("claude-review", sha, body)
        )
        self.assertTrue(
            github_pr._pipeline_verdict_lane_clean("claude-security-review", sha, body)
        )

    def test_rejects_automation_off_provenance(self) -> None:
        sha = "abc1234"
        self.assertIn("automation-off-deterministic", github_pr.PRE_AI_PROVENANCES)
        off_body = _make_automation_verdict_body(
            sha,
            code_provenance="automation-off-deterministic",
        )
        self.assertFalse(
            github_pr._pipeline_verdict_lane_clean("claude-review", sha, off_body)
        )
        self.assertTrue(
            github_pr._pipeline_verdict_lane_clean(
                "claude-security-review", sha, off_body
            )
        )

    def test_rejects_mismatched_marker_and_meta_prefix(self) -> None:
        sha = "abc1234"
        mismatched = (
            "<!-- automation-review-pull-request -->\n"
            f"<!-- factory-pr-pipeline-verdict:v1 sha={sha} outcome=pass "
            "code=pass code_findings=0 code_provenance=ai-review "
            "security=pass security_findings=0 security_provenance=ai-review -->\n"
        )
        self.assertFalse(
            github_pr._pipeline_verdict_lane_clean("claude-review", sha, mismatched)
        )


if __name__ == "__main__":
    unittest.main()
