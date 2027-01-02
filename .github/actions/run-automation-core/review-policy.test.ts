import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { DEFAULT_REVIEW_POLICY } from "#automation-core/config";

import { executeCommandAsync } from "./cli.ts";

const HEAD_SHA = "a".repeat(40);

function workspace(t: TestContext, reviewPolicy?: Readonly<Record<string, number>>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "review-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    path.join(dir, "automation.json"),
    JSON.stringify({ schemaVersion: 1, reviewPolicy }),
  );
  return dir;
}

async function resolveStage(workspaceDir: string, stage: string) {
  const { outputs } = await executeCommandAsync({ command: "resolve-config", workspaceDir, stage });
  return {
    incremental: JSON.parse(outputs["incremental-config"] ?? ""),
    stageConfig: JSON.parse(outputs["stage-config"] ?? ""),
    policy: JSON.parse(outputs["review-policy"] ?? ""),
  };
}

async function evaluate(workspaceDir: string, payload: Readonly<Record<string, unknown>> = {}) {
  const warnings: string[] = [];
  const { outputs, summaryMarkdown } = await executeCommandAsync({
    command: "evaluate-unblock",
    workspaceDir,
    warn: (message) => void warnings.push(message),
    payload: {
      unblockEnabled: true,
      headSha: HEAD_SHA,
      prNumber: 7,
      failingChecks: [{ name: "ci", conclusion: "failure", excerpt: "x" }],
      ...payload,
    },
  });
  return {
    status: outputs["unblock-status"],
    escalates: outputs["unblock-should-escalate"],
    maxRounds: outputs["unblock-max-rounds"],
    reason: outputs["unblock-reason"],
    summaryMarkdown,
    warnings,
  };
}

test("a review stage gets the values of the repository", async (t) => {
  const dir = workspace(t, { convergeAfterRound: 5, riskConfidence: 0.4 });
  for (const stage of ["code-review", "security-review"]) {
    assert.equal((await resolveStage(dir, stage)).incremental.convergeAfterRound, 5, stage);
  }
  const classifier = await resolveStage(dir, "merge-risk-classifier");
  assert.equal(classifier.stageConfig.confidenceThreshold, 0.4);
  assert.deepEqual(classifier.policy, {
    ...DEFAULT_REVIEW_POLICY,
    convergeAfterRound: 5,
    riskConfidence: 0.4,
  });
});

test("the classifier gate holds from the confidence of the repository, and from 0.7 for a changed rule", async (t) => {
  const isHeld = async (riskConfidence: number, confidence: number, policySelfEdit = false) => {
    const { outputs } = await executeCommandAsync({
      command: "evaluate-semantic-classifier",
      workspaceDir: workspace(t, { riskConfidence }),
      payload: {
        headSha: HEAD_SHA,
        policySelfEdit,
        rawOutput: {
          head_sha: HEAD_SHA,
          humanReviewRequired: !policySelfEdit,
          axis: policySelfEdit ? "none" : "design-change",
          confidence,
          scopeDeltaChanged: false,
          visibleChange: { status: "none", approvedIn: "", missingPictures: [] },
          rationale: "because",
        },
      },
    });
    return outputs["human-review-required"];
  };
  assert.equal(await isHeld(0.9, 0.8), "false");
  assert.equal(await isHeld(0.3, 0.4), "true");
  assert.equal(
    await isHeld(0.1, 0.6, true),
    "true",
    "a low value of the repository lowers no floor",
  );
  assert.equal(await isHeld(0.1, 0.7, true), "false");
});

test("the classifier command refuses an approval that cannot be from the owner", async (t) => {
  const workspaceDir = workspace(t);
  const evaluateIn = async (pullRequest: Readonly<Record<string, unknown>>) => {
    const { outputs } = await executeCommandAsync({
      command: "evaluate-semantic-classifier",
      workspaceDir,
      payload: {
        ...pullRequest,
        mode: "enforcing",
        headSha: HEAD_SHA,
        priorApprovalSha: "b".repeat(40),
        priorMergeBase: "c".repeat(40),
        currentMergeBase: "c".repeat(40),
        rawOutput: {
          head_sha: HEAD_SHA,
          humanReviewRequired: false,
          axis: "none",
          confidence: 0.9,
          scopeDeltaChanged: false,
          visibleChange: {
            status: "approved",
            approvedIn: "https://github.com/acme/app/issues/12",
            missingPictures: [],
          },
          rationale: "because",
        },
      },
    });
    const { carryForward } = JSON.parse(outputs["result-json"] ?? "");
    return [outputs["semantic-classifier-status"], carryForward.canPreserveApproval];
  };
  assert.deepEqual(await evaluateIn({ repository: "acme/app", prNumber: 7 }), ["pass", true]);
  for (const pullRequest of [
    { repository: "other/app", prNumber: 7 },
    { repository: "acme/app", prNumber: 12 },
    {},
  ]) {
    assert.deepEqual(await evaluateIn(pullRequest), ["hold", false], JSON.stringify(pullRequest));
  }
});

test("a repair stops after the rounds of the repository", async (t) => {
  const dir = workspace(t, { maxRepairRounds: 3 });
  assert.equal((await evaluate(dir, { pushedUnblockRounds: 2 })).status, "eligible");
  const spent = await evaluate(dir, { pushedUnblockRounds: 3 });
  assert.deepEqual([spent.status, spent.maxRounds], ["escalate-max-rounds", "3"]);
});

test("maxRepairRounds 0 switches the repair off and asks nobody for a session", async (t) => {
  const off = await evaluate(workspace(t, { maxRepairRounds: 0 }));
  assert.deepEqual([off.status, off.escalates, off.maxRounds], ["skipped", "false", "0"]);
  assert.match(off.reason ?? "", /maxRepairRounds is 0/u);
});

test("a repair waits for the cooldown of the repository", async (t) => {
  const recent = {
    headCommitTimestamp: "2026-01-01T00:00:00Z",
    headCommitAuthorLogin: "someone",
    nowIso: "2026-01-01T00:30:00Z",
  };
  assert.equal((await evaluate(workspace(t), recent)).status, "eligible");
  const longer = workspace(t, { authorCooldownMinutes: 60 });
  assert.equal((await evaluate(longer, recent)).reason, "active-session-cooldown");
  const byOption = await evaluate(longer, { ...recent, activeAuthorCooldownMinutes: 5 });
  assert.equal(byOption.status, "eligible");
  assert.match(byOption.summaryMarkdown, /\| 5 \| 20 \| workflow option `active-author-cooldown/u);
});

test("the workflow option max-rounds still wins, names its end and its replacement", async (t) => {
  const dir = workspace(t, { maxRepairRounds: 1 });
  const { maxRounds, summaryMarkdown, warnings } = await evaluate(dir, { maxRounds: 4 });
  assert.equal(maxRounds, "4");
  assert.match(
    summaryMarkdown,
    /`maxRepairRounds` \| 4 \| 2 \| workflow option `max-rounds`, removed on 2027-04-01/u,
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /2027-04-01\. Fix: set reviewPolicy\.maxRepairRounds/u);
  assert.deepEqual((await evaluate(dir)).warnings, []);
});

test("the run summary lists only the values that differ, with their origin", async (t) => {
  const differing = { maxRepairRounds: 1, dependabotReviewsPerDay: 5 };
  const dir = workspace(t, { ...differing, convergeAfterRound: 2 });
  const rows = [
    "| `maxRepairRounds` | 1 | 2 | `reviewPolicy.maxRepairRounds` in `automation.json` |",
    "| `dependabotReviewsPerDay` | 5 | 30 | `reviewPolicy.dependabotReviewsPerDay` in `automation.json` |",
  ];
  const report = (workspaceDir: string) =>
    executeCommandAsync({ command: "report-review-policy", workspaceDir });
  const review = (await report(dir)).summaryMarkdown;
  const repair = (await evaluate(dir)).summaryMarkdown;
  for (const summary of [review, repair]) {
    assert.deepEqual(
      summary.split("\n").filter((line) => line.startsWith("| `")),
      rows,
    );
  }
  assert.equal((await report(workspace(t))).summaryMarkdown, "");
  assert.equal((await evaluate(workspace(t))).summaryMarkdown, "");
});

test("a wrong value stops the run and names its range", async (t) => {
  const dir = workspace(t, { maxRepairRounds: 4 });
  for (const command of ["report-review-policy", "resolve-config", "evaluate-unblock"]) {
    await assert.rejects(
      executeCommandAsync({ command, workspaceDir: dir, payload: {} }),
      /reviewPolicy\.maxRepairRounds: Expected a whole number from 0 to 3, found 4/u,
    );
  }
});
