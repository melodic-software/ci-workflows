import assert from "node:assert/strict";
import test from "node:test";
import {
  attributeRedMainCulprit,
  buildFirstParentRange,
  classifyCommitStatus,
  confirmPersistentFailure,
  DEFAULT_RED_MAIN_RECOVERY_CONFIG,
  decideRedMainRecovery,
  evaluateClearedDemotionIssues,
  extractFailingCheckNames,
  extractRedMainRevertCulprit,
  isFailedRunConclusion,
  isRevertCommit,
  POST_MERGE_REVERTED_LABEL,
  planSignedRevert,
  resolveRedMainRecoveryConfig,
} from "./index.ts";

const SHA_GREEN = "1".repeat(40);
const SHA_MID = "2".repeat(40);
const SHA_CULPRIT = "3".repeat(40);
const SHA_HEAD = "4".repeat(40);

test("extractFailingCheckNames omits aggregate CI Status wrapper when specific jobs fail", () => {
  const checks = extractFailingCheckNames([
    { id: 1, name: "CI Status", conclusion: "failure" },
    {
      id: 2,
      name: "Unit Tests",
      conclusion: "failure",
      failedSteps: ["npm test"],
    },
    { id: 3, name: "Lint", conclusion: "success" },
  ]);
  assert.deepEqual(checks, ["Unit Tests", "Unit Tests: npm test"]);

  const onlyGate = extractFailingCheckNames([
    { id: 1, name: "CI Status", conclusion: "failure" },
  ]);
  assert.deepEqual(onlyGate, ["CI Status"]);
});

test("confirmPersistentFailure and attributeRedMainCulprit isolate unique green-to-red transition", () => {
  const confirmed = confirmPersistentFailure(
    {
      attempt: 1,
      conclusion: "failure",
      failingChecks: ["Unit Tests", "Lint"],
    },
    { attempt: 2, conclusion: "failure", failingChecks: ["Unit Tests"] },
  );
  assert.equal(confirmed.confirmed, true);
  assert.deepEqual(confirmed.overlappingChecks, ["Unit Tests"]);

  const flaky = confirmPersistentFailure(
    { attempt: 1, conclusion: "failure", failingChecks: ["Unit Tests"] },
    { attempt: 2, conclusion: "success", failingChecks: [] },
  );
  assert.equal(flaky.confirmed, false);

  const range = buildFirstParentRange({
    baseGreenSha: SHA_GREEN,
    headRedSha: SHA_HEAD,
    commits: [
      { sha: SHA_HEAD, parentSha: SHA_CULPRIT },
      { sha: SHA_CULPRIT, parentSha: SHA_MID },
      { sha: SHA_MID, parentSha: SHA_GREEN },
    ],
  });
  assert.deepEqual(range, [SHA_MID, SHA_CULPRIT, SHA_HEAD]);

  const statusCulprit = classifyCommitStatus({
    conclusion: "failure",
    firstAttempt: {
      attempt: 1,
      conclusion: "failure",
      failingChecks: ["Unit Tests"],
    },
    latestAttempt: {
      attempt: 2,
      conclusion: "failure",
      failingChecks: ["Unit Tests"],
    },
    headFailingChecks: ["Unit Tests"],
    requireConfirmedRerun: true,
  });
  assert.equal(statusCulprit, "red");

  const attr = attributeRedMainCulprit({
    baseGreenSha: SHA_GREEN,
    range: range ?? [],
    statusesBySha: {
      [SHA_MID]: "green",
      [SHA_CULPRIT]: statusCulprit,
      [SHA_HEAD]: "red",
    },
  });
  assert.equal(attr.culpritSha, SHA_CULPRIT);
});

test("attributeRedMainCulprit names the only commit since the last green run and no commit otherwise", () => {
  const attribute = (range: readonly string[]) =>
    attributeRedMainCulprit({
      baseGreenSha: SHA_GREEN,
      range,
      statusesBySha: { [SHA_HEAD]: "red" },
    });

  assert.equal(attribute([SHA_HEAD]).culpritSha, SHA_HEAD);

  const several = attribute([SHA_MID, SHA_CULPRIT, SHA_HEAD]);
  assert.equal(several.culpritSha, null);
  assert.equal(
    several.reason,
    `ambiguous attribution: 3 commits since the last green run (${[SHA_MID, SHA_CULPRIT, SHA_HEAD].map((sha) => sha.slice(0, 12)).join(", ")}), and 2 of them had no run of their own`,
  );

  const none = attribute([]);
  assert.equal(none.culpritSha, null);
  assert.match(none.reason, /also the last green commit/u);
});

test("decideRedMainRecovery enforces caps, age limits, revert loops, and clean applicability", () => {
  const config = resolveRedMainRecoveryConfig({ dailyCap: 2 });
  assert.equal(config.dailyCap, 2);
  assert.equal(
    config.maxCulpritAgeHours,
    DEFAULT_RED_MAIN_RECOVERY_CONFIG.maxCulpritAgeHours,
  );

  const autoRevert = decideRedMainRecovery({
    culprit: {
      sha: SHA_CULPRIT,
      message: "feat: tighten cache (#412)",
      mergedAt: "2026-12-22T10:00:00Z",
      prNumber: 412,
      enqueuerLogin: "melodic-automation-lanes[bot]",
    },
    trustedEnqueuers: ["melodic-automation-lanes[bot]"],
    config,
    nowIso: "2026-12-22T11:00:00Z",
    revertsInLast24h: 0,
    alreadyDecided: false,
    revertAppliesCleanly: true,
    canPushRevert: true,
  });
  assert.equal(autoRevert.decision, "auto-revert");

  const revertLoop = decideRedMainRecovery({
    culprit: {
      sha: SHA_CULPRIT,
      message: "revert: undo prior change",
      mergedAt: "2026-12-22T10:00:00Z",
      enqueuerLogin: "melodic-automation-lanes[bot]",
    },
    trustedEnqueuers: ["melodic-automation-lanes[bot]"],
    config,
    nowIso: "2026-12-22T11:00:00Z",
    revertsInLast24h: 0,
    alreadyDecided: false,
    revertAppliesCleanly: true,
    canPushRevert: true,
  });
  assert.equal(isRevertCommit("revert: undo prior change"), true);
  assert.equal(revertLoop.decision, "escalate-human");

  const plan = planSignedRevert({
    culprit: {
      sha: SHA_CULPRIT,
      message: "feat: tighten cache (#412)",
      mergedAt: "2026-12-22T10:00:00Z",
      prNumber: 412,
    },
    failingRunUrl: "https://github.com/melodic-software/demo/actions/runs/99",
    failingChecks: ["Unit Tests"],
  });
  assert.equal(plan.branchName, `red-main-revert/${SHA_CULPRIT.slice(0, 12)}`);
  assert.equal(plan.culpritPrLabel, POST_MERGE_REVERTED_LABEL);
  assert.deepEqual(plan.revertPrLabels, ["auto-revert", "break-glass"]);
  assert.equal(extractRedMainRevertCulprit(plan.prBody), SHA_CULPRIT);
});

test("evaluateClearedDemotionIssues closes issues whose failing SHA is an ancestor of a newer green tip", () => {
  const result = evaluateClearedDemotionIssues({
    openDemotionIssues: [
      {
        number: 10,
        title: "Red main",
        failingSha: SHA_CULPRIT,
        createdAt: "2026-12-22T10:00:00Z",
      },
      {
        number: 11,
        title: "Newer red main",
        failingSha: SHA_HEAD,
        createdAt: "2026-12-22T12:00:00Z",
      },
    ],
    latestGreenSha: SHA_MID,
    latestGreenAt: "2026-12-22T11:00:00Z",
    greenAncestorShas: [SHA_CULPRIT, SHA_GREEN],
  });
  assert.deepEqual(result.clearedIssueNumbers, [10]);
  assert.deepEqual(result.remainingIssueNumbers, [11]);
});

const REVERTIBLE_CULPRIT = {
  culprit: {
    sha: SHA_CULPRIT,
    message: "feat: tighten cache (#412)",
    mergedAt: "2026-12-22T10:00:00Z",
  },
  trustedEnqueuers: [],
  config: DEFAULT_RED_MAIN_RECOVERY_CONFIG,
  nowIso: "2026-12-22T11:00:00Z",
  revertsInLast24h: 0,
  alreadyDecided: false,
  revertAppliesCleanly: true,
};
const NO_PUSH_TOKEN =
  "recovery has no token that can push a revert, so main needs a fix in a new pull request";

test("a culprit is fixed forward when recovery cannot push a revert", () => {
  assert.equal(
    decideRedMainRecovery({ ...REVERTIBLE_CULPRIT, canPushRevert: true })
      .decision,
    "auto-revert",
  );
  assert.deepEqual(
    decideRedMainRecovery({ ...REVERTIBLE_CULPRIT, canPushRevert: false }),
    { decision: "fix-forward", reasons: [NO_PUSH_TOKEN] },
  );
});

test("isFailedRunConclusion accepts only the conclusions of a run that failed", () => {
  for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
    assert.equal(isFailedRunConclusion(conclusion), true, conclusion);
  }
  for (const conclusion of [
    "success",
    "cancelled",
    "skipped",
    "neutral",
    "stale",
    "action_required",
  ]) {
    assert.equal(isFailedRunConclusion(conclusion), false, conclusion);
  }
});
