import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";

import { TEXT_RULES } from "../../shared/text-rules/text-rules.fixture.ts";
import { evaluateSimplifyCadence, evaluateSimplifyResult, selectSimplifyTargets } from "./index.ts";

test("evaluateSimplifyCadence triggers when merge threshold is reached", () => {
  const notYet = evaluateSimplifyCadence({
    policy: DEFAULT_AUTOMATION_CONFIG.simplification,
    mergesSinceLastRun: 3,
    commitsSinceLastRun: 12,
    hoursSinceLastRun: 10,
  });
  assert.equal(notYet.due, false);
  assert.equal(notYet.remainingBeforeTrigger, 2);

  const due = evaluateSimplifyCadence({
    policy: DEFAULT_AUTOMATION_CONFIG.simplification,
    mergesSinceLastRun: 5,
    commitsSinceLastRun: 12,
    hoursSinceLastRun: 10,
  });
  assert.equal(due.due, true);
  assert.equal(due.remainingBeforeTrigger, 0);

  const firstIntervalRun = evaluateSimplifyCadence({
    policy: {
      ...DEFAULT_AUTOMATION_CONFIG.simplification,
      trigger: "post-merge-interval",
      intervalHours: 24,
      cadence: { kind: "interval-hours", threshold: 24 },
    },
    mergesSinceLastRun: 2,
    commitsSinceLastRun: 2,
    hoursSinceLastRun: 0,
    hasPriorRun: false,
  });
  assert.equal(firstIntervalRun.due, true);

  const recentIntervalRun = evaluateSimplifyCadence({
    policy: {
      ...DEFAULT_AUTOMATION_CONFIG.simplification,
      trigger: "post-merge-interval",
      intervalHours: 24,
      cadence: { kind: "interval-hours", threshold: 24 },
    },
    mergesSinceLastRun: 2,
    commitsSinceLastRun: 2,
    hoursSinceLastRun: 4,
    hasPriorRun: true,
  });
  assert.equal(recentIntervalRun.due, false);
  assert.equal(recentIntervalRun.remainingBeforeTrigger, 20);

  const selected = selectSimplifyTargets(
    [
      { path: "a.ts", lineDelta: 50, complexityScore: 10 },
      { path: "b.ts", lineDelta: 20, complexityScore: 18 },
    ],
    1,
  );
  assert.deepEqual(selected.targetPaths, ["b.ts"]);
  assert.deepEqual(selected.skippedPaths, ["a.ts"]);
});

for (const risk of [undefined, { door: "trap", rollback: "Revert.", blast_radius: "CI" }]) {
  test(`a change is published as unverified with the risk report ${JSON.stringify(risk)}`, () => {
    const result = evaluateSimplifyResult({
      textRules: TEXT_RULES,
      rawOutput: {
        status: "changes-proposed",
        commits_reviewed: 1,
        files_simplified: ["src/a.ts"],
        verification_command: "npm test",
        verification_passed: true,
        risk,
        summary: "Removes a helper.",
      },
      hasPatchArtifact: true,
    });
    assert.equal(result.shouldPublishPatch, true);
    assert.match(result.prBody, /\*\*Unverified:\*\* The run reported nothing about the risk/u);
  });
}

test("evaluateSimplifyResult gates verified patches and renders <=40-line briefings and sticky cards", () => {
  const verified = evaluateSimplifyResult({
    textRules: TEXT_RULES,
    rawOutput: {
      status: "changes-proposed",
      commits_reviewed: 3,
      files_simplified: ["src/a.ts", "src/b.ts"],
      verification_command: "npm test",
      verification_passed: true,
      risk: null,
      summary: "Collapsed duplicate guard branches into shared helper.",
    },
    hasPatchArtifact: true,
    headSha: "0123456789abcdef0123456789abcdef01234567",
    prNumber: 42,
    baseBranch: "main",
  });
  assert.equal(verified.valid, true);
  assert.equal(verified.shouldPublishPatch, true);
  assert.equal(verified.filesSimplifiedCount, 2);
  assert.ok(verified.prBody.split("\n").length <= 40);
  assert.match(verified.stickyComment, /<!-- automation-simplify-code -->/);
  assert.match(verified.stickyComment, /<details>/);

  const unverified = evaluateSimplifyResult({
    textRules: TEXT_RULES,
    rawOutput: {
      status: "changes-proposed",
      commits_reviewed: 1,
      files_simplified: ["src/a.ts"],
      verification_command: "npm test",
      verification_passed: false,
      risk: null,
      summary: "Attempted refactor failed test.",
    },
    hasPatchArtifact: true,
  });
  assert.equal(unverified.valid, true);
  assert.equal(unverified.shouldPublishPatch, false);
  assert.equal(unverified.status, "failed");
  assert.match(unverified.stickyComment, /<details open>/);

  const invalid = evaluateSimplifyResult({
    textRules: TEXT_RULES,
    rawOutput: { status: "unknown" },
    hasPatchArtifact: false,
  });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.shouldPublishPatch, false);
  assert.match(invalid.stickyComment, /<details open>/);
});
