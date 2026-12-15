"""Auto-merge gate on the comment that the live pull request review really renders."""

from __future__ import annotations

import datetime as dt
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import github_pr
import runtime

RUN_RAW = runtime.run_raw
GITHUB_DIR = Path(__file__).resolve().parents[2]
SHA, OLD_SHA = "c" * 40, "d" * 40
BOTH = "claude-review and claude-security-review"
CLEAN = {
    "pipelineOutcome": "pass",
    "codeVerdict": "pass",
    "codeProvenance": "",
    "codeFindingsCount": 0,
    "securityVerdict": "pass",
    "securityProvenance": "",
    "securityFindingsCount": 0,
    "specStatus": "skip",
}


RENDER_JS = """
import { readFileSync } from "node:fs";
const [stageUrl, coreUrl, tmp] = process.argv.slice(1);
const { stageWorkflowPayload } = await import(stageUrl);
const { executeCommandAsync } = await import(coreUrl);
const bodies = [];
for (const [reduced, sha] of JSON.parse(readFileSync(0, "utf8"))) {
  const payloadFile = tmp + "/payload.json";
  stageWorkflowPayload("pr-verdict-comment-payload", {
    REDUCED_JSON: JSON.stringify(reduced),
    HEAD_SHA: sha,
    COMMENT_PAYLOAD: payloadFile,
    COMMENT_OUT: tmp + "/comment.md",
  });
  const command = "render-verdict-comment";
  await executeCommandAsync({ command, workspaceDir: tmp, payloadFile });
  bodies.push(readFileSync(tmp + "/comment.md", "utf8"));
}
process.stdout.write(JSON.stringify(bodies));
"""


def render_comments(cases: list[tuple[dict[str, Any], str]]) -> list[str]:
    """Run the review workflow's own two commands on each reduced result."""
    stage = GITHUB_DIR / "scripts" / "stage-workflow-payload.mjs"
    core = GITHUB_DIR / "actions" / "run-automation-core" / "cli.ts"
    with tempfile.TemporaryDirectory() as tmp:
        out = runtime.run(
            [
                *["node", "--input-type=module", "--eval", RENDER_JS, "--"],
                *[stage.as_uri(), core.as_uri(), tmp],
            ],
            input_text=json.dumps(
                [({**CLEAN, **changes}, sha) for changes, sha in cases]
            ),
        )
    bodies: list[str] = json.loads(out)
    return bodies


class ReviewCommentGateTest(unittest.TestCase):
    """Auto-merge arms only on a clean review of the current commit by the trusted bot."""

    def arm(
        self, body: str, login: str = "github-actions[bot]"
    ) -> tuple[dict[str, Any], list[list[str]]]:
        calls: list[list[str]] = []

        def fake_run(args: list[str], **_: Any) -> str:
            calls.append(args)
            if "--paginate" not in args:
                return ""
            comments = [{"user": {"login": login}, "body": body}]
            proc = RUN_RAW(
                ["jq", "-r", args[args.index("--jq") + 1]],
                input_text=json.dumps(comments),
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return proc.stdout

        bump: dict[str, Any] = {"pr": 11}
        tip = {"sha": SHA, "date": dt.datetime.now(dt.UTC).isoformat()}
        disarmed = subprocess.CompletedProcess([], 0, "", "")
        with (
            mock.patch.object(runtime, "run", side_effect=fake_run),
            mock.patch.object(runtime, "run_raw", return_value=disarmed),
        ):
            github_pr.arm_auto_merge(bump, [], "o/r", tip)
        return bump, [c for c in calls if "--auto" in c]

    def test_arms_on_a_clean_review_of_the_current_commit(self) -> None:
        cases: list[dict[str, Any]] = [{}, {"codeProvenance": "codex-fallback"}]
        bodies = render_comments([(changes, SHA) for changes in cases])
        for changes, body in zip(cases, bodies, strict=True):
            with self.subTest(changes):
                bump, armed = self.arm(body)
                self.assertEqual(len(armed), 1)
                self.assertTrue(bump["autoMerge"])

    def test_waits_for_anything_else(self) -> None:
        code, security = "claude-review", "claude-security-review"
        cases: dict[str, tuple[dict[str, Any], str, str]] = {
            "older commit": ({}, OLD_SHA, BOTH),
            "no commit": ({}, "", BOTH),
            "code review missing": ({"codeVerdict": None}, SHA, code),
            "security review missing": ({"securityVerdict": None}, SHA, security),
            "code review failed": ({"codeVerdict": "fail"}, SHA, code),
            "security review failed": ({"securityVerdict": "fail"}, SHA, security),
            "code review skipped": ({"codeVerdict": "skip"}, SHA, code),
            "security review skipped": ({"securityVerdict": "skip"}, SHA, security),
            "one code finding": ({"codeFindingsCount": 1}, SHA, code),
            "code finding count missing": ({"codeFindingsCount": None}, SHA, code),
            "code finding count empty": ({"codeFindingsCount": ""}, SHA, code),
            "security finding count missing": (
                {"securityFindingsCount": None},
                SHA,
                security,
            ),
            "security finding count empty": (
                {"securityFindingsCount": ""},
                SHA,
                security,
            ),
            "one security finding": ({"securityFindingsCount": 1}, SHA, security),
            "agents off": (
                {"codeProvenance": "automation-off-deterministic"},
                SHA,
                code,
            ),
            "degraded": (
                {"securityProvenance": "degraded-deterministic"},
                SHA,
                security,
            ),
            "pipeline on hold": ({"pipelineOutcome": "hold"}, SHA, BOTH),
            "pipeline failed": ({"pipelineOutcome": "fail"}, SHA, BOTH),
        }
        bodies = render_comments([(c, sha) for c, sha, _ in cases.values()])
        for (name, (_, _, waiting)), body in zip(cases.items(), bodies, strict=True):
            with self.subTest(name):
                bump, armed = self.arm(body)
                self.assertEqual(armed, [])
                self.assertFalse(bump["autoMerge"])
                self.assertEqual(bump["detail"], f"waits for {waiting} on {SHA[:12]}")

    def test_waits_when_another_account_posted_the_comment(self) -> None:
        [body] = render_comments([({}, SHA)])
        for login in ("someone", "github-actions", "melodic-ai[bot]"):
            with self.subTest(login):
                bump, armed = self.arm(body, login)
                self.assertEqual(armed, [])
                self.assertEqual(bump["detail"], f"waits for {BOTH} on {SHA[:12]}")


if __name__ == "__main__":
    unittest.main()
