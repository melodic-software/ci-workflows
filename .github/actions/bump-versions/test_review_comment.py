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
import publish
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
        self, *bodies: str, login: str = "github-actions[bot]"
    ) -> tuple[dict[str, Any], list[list[str]]]:
        def fake_run(args: list[str], **_: Any) -> str:
            if "--paginate" not in args:
                return ""
            comments = [{"user": {"login": login}, "body": body} for body in bodies]
            proc = RUN_RAW(
                ["jq", "-r", args[args.index("--jq") + 1]],
                input_text=json.dumps(comments),
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return proc.stdout

        bump: dict[str, Any] = {"pr": 11}
        tip = {"sha": SHA, "date": dt.datetime.now(dt.UTC).isoformat()}
        merged = subprocess.CompletedProcess([], 0, "", "")
        with (
            mock.patch.object(runtime, "run", side_effect=fake_run),
            mock.patch.object(runtime, "run_raw", return_value=merged) as run_raw,
        ):
            github_pr.arm_auto_merge(bump, [], "o/r", tip)
        calls = [c.args[0] for c in run_raw.call_args_list]
        return bump, [args for args in calls if "--auto" in args]

    def test_arms_on_a_clean_review_of_the_current_commit(self) -> None:
        cases: list[dict[str, Any]] = [
            {},
            {"codeProvenance": "codex-fallback"},
            {"codeFindingsCount": 1},
            {"securityFindingsCount": 1},
        ]
        bodies = render_comments([(changes, SHA) for changes in cases])
        for login in ("github-actions[bot]", "melodic-automation-lanes[bot]"):
            for changes, body in zip(cases, bodies, strict=True):
                with self.subTest(login=login, changes=changes):
                    bump, armed = self.arm(body, login=login)
                    self.assertEqual(len(armed), 1)
                    self.assertEqual(armed[0][-2:], ["--match-head-commit", SHA])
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

    def test_waits_while_any_review_of_the_current_commit_is_not_passing(self) -> None:
        cases: list[tuple[dict[str, Any], str]] = [
            ({}, SHA),
            ({"codeVerdict": "fail"}, SHA),
            ({"codeVerdict": "fail"}, OLD_SHA),
        ]
        clean, failing, old_failing = render_comments(cases)
        for bodies in ((clean, failing), (failing, clean)):
            bump, armed = self.arm(*bodies)
            self.assertEqual(armed, [])
            self.assertEqual(bump["detail"], f"waits for claude-review on {SHA[:12]}")
        self.assertEqual(len(self.arm(clean, old_failing)[1]), 1)
        lanes = [
            f"<!-- claude-lane-reviewed-head lane={lane} sha={SHA} -->\n"
            f"**{lane}** reviewed `{SHA}`: pass; 0 finding(s), none"
            for lane in github_pr.REVIEW_LANES
        ]
        self.assertEqual(len(self.arm(*lanes)[1]), 1)
        self.assertEqual(self.arm(failing, *lanes)[1], [])

    def test_waits_when_another_account_posted_the_comment(self) -> None:
        [body] = render_comments([({}, SHA)])
        for login in ("someone", "github-actions", "melodic-ai[bot]"):
            with self.subTest(login):
                bump, armed = self.arm(body, login=login)
                self.assertEqual(armed, [])
                self.assertEqual(bump["detail"], f"waits for {BOTH} on {SHA[:12]}")


class RebuiltBumpTest(unittest.TestCase):
    """A rebuilt bump drops its old auto-merge before the branch moves."""

    def rebuild(self, disarm: subprocess.CompletedProcess[str]) -> list[str]:
        """Publish over an open bump and list what happened to it, in order."""
        steps: list[str] = []

        def run_raw(_args: list[str]) -> subprocess.CompletedProcess[str]:
            if disarm.returncode == 0:
                steps.append("disarm")
            return disarm

        def run(args: list[str]) -> str:
            if "edit" in args:
                raise runtime.BumpError("stop after the move")
            return "true"

        old = {"number": 11, "body": "", "mergeable": "MERGEABLE"}
        hooks = publish.PublishHooks(
            own_prs=lambda *_: [old],
            branch_tip=lambda *_: {"sha": OLD_SHA, "date": ""},
            signed_commit=lambda *_: {"sha": SHA, "date": ""},
            update_ref=lambda *_: steps.append("move"),
        )
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(runtime, "run", side_effect=run),
            mock.patch.object(runtime, "run_raw", side_effect=run_raw),
            mock.patch.object(github_pr, "pr_body", return_value=""),
            self.assertRaises(runtime.BumpError),
        ):
            pub = publish.PublishContext(
                out=Path(tmp),
                repo="o/r",
                base=OLD_SHA,
                app_slug="app",
                workflow_url="",
                results={"policy": "", "prNotes": []},
                base_branch="main",
                hooks=hooks,
            )
            publish.publish_bump({"branch": "b", "name": "n", "targets": "t"}, [], pub)
        return steps

    def test_disarms_before_the_branch_moves(self) -> None:
        disarmed = subprocess.CompletedProcess([], 0, "", "")
        self.assertEqual(self.rebuild(disarmed), ["disarm", "move"])

    def test_leaves_the_branch_alone_while_still_armed(self) -> None:
        still_armed = subprocess.CompletedProcess([], 1, "", "try again")
        self.assertEqual(self.rebuild(still_armed), [])


if __name__ == "__main__":
    unittest.main()
