import assert from "node:assert/strict";
import test from "node:test";

import { reducePrPipelineVerdicts, scoreMergeRisk } from "./index.ts";
import { HEAD_SHA } from "./merge-risk-hold.fixture.ts";

const basePass = {
  headSha: HEAD_SHA,
  ctxResult: "success",
  stage: "all",
  runCodeReview: true,
  runSecurityReview: true,
  runSpecVerify: false,
  specEnabled: false,
  specSkip: true,
  partitions: [{ id: "1", partitionId: "p1" }],
  expectedCoverageMode: "full" as const,
  codeVerdictsByPartition: {
    p1: {
      data: {
        verdict: "pass",
        head_sha: HEAD_SHA,
        coverage_mode: "full" as const,
        files_reviewed: ["src/quota-label.ts"],
        findings: [],
      },
    },
  },
  securityVerdictsByPartition: {
    p1: {
      data: {
        verdict: "pass",
        head_sha: HEAD_SHA,
        coverage_mode: "full" as const,
        files_reviewed: ["src/quota-label.ts"],
        findings: [],
      },
    },
  },
  specResult: "skipped",
  mergeRiskEscalated: true,
};

test("semantic merge-risk-classifier clean allow clears deterministic escalateOn billing while keeping HOLD_PATH_FLOOR and security non-overridable", () => {
  const cleanAllowOutcome = {
    mode: "enforcing" as const,
    status: "pass" as const,
    humanReviewRequired: false,
    axis: "none" as const,
    confidence: 0.94,
    scopeDeltaChanged: false,
    policySelfEdit: false,
    breakGlassApplied: false,
    reason: "Formatting change only; zero cloud, infrastructure, or cost impact",
  };

  const advisoryKeepsHold = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: { ...cleanAllowOutcome, mode: "advisory" },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(advisoryKeepsHold.mergeRiskHold, true);
  assert.equal(advisoryKeepsHold.verifyHold, true);
  assert.equal(advisoryKeepsHold.pipelineOutcome, "hold");
  assert.ok(
    advisoryKeepsHold.advisoryReasons.some((r) =>
      r.includes("until semanticClassifier.mode is enforcing"),
    ),
  );

  const clearedEnforcing = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: cleanAllowOutcome,
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(clearedEnforcing.mergeRiskHold, false);
  assert.equal(clearedEnforcing.verifyHold, false);
  assert.equal(clearedEnforcing.pipelineOutcome, "pass");
  assert.ok(
    clearedEnforcing.advisoryReasons.some((r) =>
      r.includes("cleared by enforcing semantic classifier"),
    ),
  );

  const hardIacNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: cleanAllowOutcome,
    changedPaths: ["infra/main.tf"],
  });
  assert.equal(hardIacNeverCleared.mergeRiskHold, true);
  assert.equal(hardIacNeverCleared.pipelineOutcome, "hold");

  const missingChangedPathsFailsClosed = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: cleanAllowOutcome,
  });
  assert.equal(missingChangedPathsFailsClosed.mergeRiskHold, true);
  assert.equal(missingChangedPathsFailsClosed.pipelineOutcome, "hold");

  const pureRenameIntoHardIac = scoreMergeRisk({
    files: [
      {
        filename: "infra/gpu.tf",
        oldFilename: "x.txt",
        status: "R100",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
    ],
  });
  assert.ok(
    pureRenameIntoHardIac.escalationReasons.some((r) =>
      r.includes("matched hard-IaC billing path"),
    ),
  );
  const pureRenameIntoHeld = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: pureRenameIntoHardIac.escalationReasons,
    semanticClassifierOutcome: cleanAllowOutcome,
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(pureRenameIntoHeld.mergeRiskHold, true);

  const renameOutOfHardIac = scoreMergeRisk({
    files: [
      {
        filename: "scripts/runner.yml",
        oldFilename: "terraform/runner.yml",
        status: "R100",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
    ],
  });
  assert.ok(
    renameOutOfHardIac.escalationReasons.some((r) => r.includes("matched hard-IaC billing path")),
  );
  const renameOutOfHeld = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: renameOutOfHardIac.escalationReasons,
    semanticClassifierOutcome: cleanAllowOutcome,
    changedPaths: ["scripts/runner.yml"],
  });
  assert.equal(renameOutOfHeld.mergeRiskHold, true);

  const configuredThresholdHonored = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: { ...cleanAllowOutcome, confidence: 0.75 },
    semanticClearConfidenceThreshold: 0.9,
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(configuredThresholdHonored.mergeRiskHold, true);
  assert.equal(configuredThresholdHonored.pipelineOutcome, "hold");

  const holdFloorNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: [
      "matched HOLD_PATH_FLOOR (automation.json)",
      "matched escalateOn rule 'billing'",
    ],
    semanticClassifierOutcome: { ...cleanAllowOutcome, mode: "enforcing", confidence: 1 },
  });
  assert.equal(holdFloorNeverCleared.mergeRiskHold, true);
  assert.equal(holdFloorNeverCleared.verifyHold, true);
  assert.equal(holdFloorNeverCleared.pipelineOutcome, "hold");

  const securityPathNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'security-path'"],
    semanticClassifierOutcome: cleanAllowOutcome,
  });
  assert.equal(securityPathNeverCleared.mergeRiskHold, true);
  assert.equal(securityPathNeverCleared.pipelineOutcome, "hold");

  const costRiskAxisNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: {
      ...cleanAllowOutcome,
      axis: "cost-risk",
    },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(costRiskAxisNeverCleared.mergeRiskHold, true);

  const humanReviewRequiredNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: {
      ...cleanAllowOutcome,
      humanReviewRequired: true,
    },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(humanReviewRequiredNeverCleared.mergeRiskHold, true);

  const lowConfidenceNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: {
      ...cleanAllowOutcome,
      confidence: 0.55,
    },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(lowConfidenceNeverCleared.mergeRiskHold, true);

  const classifierOffNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: {
      ...cleanAllowOutcome,
      mode: "off",
    },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(classifierOffNeverCleared.mergeRiskHold, true);

  const emptyReasonsFailClosed = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: [],
    semanticClassifierOutcome: cleanAllowOutcome,
  });
  assert.equal(emptyReasonsFailClosed.mergeRiskHold, true);

  const ownerReleasedHoldFloor = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/_pr-run-checks.yml)"],
    ownerRelease: {
      valid: true,
      source: "owner-release-command",
      actorLogin: "owner",
      matchedSha: HEAD_SHA,
      reason: `merge-risk hold released by owner (owner) for ${HEAD_SHA.slice(0, 7)} via owner-release-command`,
    },
  });
  assert.equal(ownerReleasedHoldFloor.mergeRiskHold, false);
  assert.equal(ownerReleasedHoldFloor.ownerReleased, true);
  assert.equal(ownerReleasedHoldFloor.verifyHold, false);
  assert.equal(ownerReleasedHoldFloor.pipelineOutcome, "pass");
  assert.equal(ownerReleasedHoldFloor.shouldSetFailed, false);
  assert.ok(ownerReleasedHoldFloor.advisoryReasons.some((r) => r.includes("released by owner")));

  const wrongShaReleaseStillHolds = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/_pr-run-checks.yml)"],
    ownerRelease: {
      valid: false,
      reason: "no valid SHA-bound owner release receipt found",
    },
  });
  assert.equal(wrongShaReleaseStillHolds.mergeRiskHold, true);
  assert.equal(wrongShaReleaseStillHolds.ownerReleased, false);
  assert.equal(wrongShaReleaseStillHolds.pipelineOutcome, "hold");

  const mismatchedMatchedShaStillHolds = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/_pr-run-checks.yml)"],
    ownerRelease: {
      valid: true,
      source: "owner-release-command",
      actorLogin: "owner",
      matchedSha: "b".repeat(40),
      reason: "stale receipt for prior commit",
    },
  });
  assert.equal(mismatchedMatchedShaStillHolds.mergeRiskHold, true);
  assert.equal(mismatchedMatchedShaStillHolds.pipelineOutcome, "hold");
});

test("an owner release answers the review questions that the held commit showed, and nothing else", () => {
  const finding = {
    severity: "error",
    path: "src/quota-label.ts",
    line: 1,
    message: "Agents start runs without a prompt.",
    action: "Ask the owner.",
  };
  const review = (verdict: string) => ({
    p1: {
      data: {
        ...basePass.codeVerdictsByPartition.p1.data,
        verdict,
        findings: verdict === "pass" ? [] : [finding],
      },
    },
  });
  const reduce = (
    verdicts: { code?: string; security?: string },
    release?: { matchedSha?: string; answeredReviews?: readonly string[] },
  ) =>
    reducePrPipelineVerdicts({
      ...basePass,
      mergeRiskEscalated: false,
      codeVerdictsByPartition: review(verdicts.code ?? "pass"),
      securityVerdictsByPartition: review(verdicts.security ?? "pass"),
      ownerRelease: release && {
        valid: true,
        source: "owner-release-command",
        matchedSha: HEAD_SHA,
        reason: "released by owner",
        ...release,
      },
    }).pipelineOutcome;
  const answersBoth = { answeredReviews: ["code", "security"] };

  assert.equal(reduce({ security: "escalate" }), "hold");
  assert.equal(reduce({ security: "escalate" }, answersBoth), "pass");
  assert.equal(reduce({ code: "escalate" }), "hold");
  assert.equal(reduce({ code: "escalate" }, answersBoth), "pass");

  assert.equal(reduce({ security: "escalate" }, {}), "hold");
  assert.equal(reduce({ security: "escalate" }, { answeredReviews: ["code"] }), "hold");
  assert.equal(
    reduce({ security: "escalate" }, { ...answersBoth, matchedSha: "b".repeat(40) }),
    "hold",
  );
  assert.equal(reduce({ security: "fail" }, answersBoth), "fail");
  assert.equal(reduce({ code: "changes-requested" }, answersBoth), "fail");
});
