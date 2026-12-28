import assert from "node:assert/strict";
import test from "node:test";

import {
  type ReducePrPipelineVerdictsParams,
  reducePrPipelineVerdicts,
  scoreMergeRisk,
} from "./index.ts";
import { HEAD_SHA } from "./merge-risk-hold.fixture.ts";

const partitionId = "p1";
const quotaPath = "src/quota-label.ts";
const billing = "matched escalateOn rule 'billing'";
const floor = "matched HOLD_PATH_FLOOR (.github/workflows/_pr-run-checks.yml)";
const passingReview = {
  [partitionId]: {
    data: {
      verdict: "pass",
      head_sha: HEAD_SHA,
      partition_id: partitionId,
      coverage_mode: "full" as const,
      files_reviewed: [quotaPath],
      findings: [],
    },
  },
};

const basePass = {
  headSha: HEAD_SHA,
  ctxResult: "success",
  stage: "all",
  runCodeReview: true,
  runSecurityReview: true,
  runSpecVerify: false,
  specEnabled: false,
  specSkip: true,
  partitions: [{ id: "1", partitionId }],
  expectedCoverageMode: "full" as const,
  codeVerdictsByPartition: passingReview,
  securityVerdictsByPartition: passingReview,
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

  const classify = (changes: Partial<ReducePrPipelineVerdictsParams>) =>
    reducePrPipelineVerdicts({
      ...basePass,
      mergeRiskEscalationReasons: [billing],
      changedPaths: [quotaPath],
      semanticClassifierOutcome: cleanAllowOutcome,
      ...changes,
    });

  const assertHeld = (changes: Partial<ReducePrPipelineVerdictsParams>) => {
    const result = classify(changes);
    assert.equal(result.mergeRiskHold, true);
    assert.equal(result.verifyHold, true);
    assert.equal(result.pipelineOutcome, "hold");
    return result;
  };

  const advisory = assertHeld({
    semanticClassifierOutcome: { ...cleanAllowOutcome, mode: "advisory" },
  });
  assert.match(advisory.advisoryReasons.join(" "), /until semanticClassifier.mode is enforcing/u);
  const cleared = classify({});
  assert.equal(cleared.mergeRiskHold, false);
  assert.equal(cleared.verifyHold, false);
  assert.equal(cleared.pipelineOutcome, "pass");
  assert.match(cleared.advisoryReasons.join(" "), /cleared by enforcing semantic classifier/u);

  assertHeld({ changedPaths: ["infra/main.tf"] });
  assertHeld({ changedPaths: undefined });
  for (const [filename, oldFilename, path] of [
    ["infra/gpu.tf", "x.txt", quotaPath],
    ["scripts/runner.yml", "terraform/runner.yml", "scripts/runner.yml"],
  ] as const) {
    const { escalationReasons } = scoreMergeRisk({
      files: [{ filename, oldFilename, status: "R100", additions: 0, deletions: 0, changes: 0 }],
    });
    assert.match(escalationReasons.join(" "), /matched hard-IaC billing path/u);
    assertHeld({ mergeRiskEscalationReasons: escalationReasons, changedPaths: [path] });
  }
  assertHeld({
    semanticClassifierOutcome: { ...cleanAllowOutcome, confidence: 0.75 },
    semanticClearConfidenceThreshold: 0.9,
  });
  assertHeld({
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (automation.json)", billing],
    semanticClassifierOutcome: { ...cleanAllowOutcome, confidence: 1 },
  });
  assertHeld({ mergeRiskEscalationReasons: ["matched escalateOn rule 'security-path'"] });
  assertHeld({ mergeRiskEscalationReasons: [] });
  for (const change of [
    { axis: "cost-risk" },
    { humanReviewRequired: true },
    { confidence: 0.55 },
    { mode: "off" },
  ] as const) {
    assertHeld({ semanticClassifierOutcome: { ...cleanAllowOutcome, ...change } });
  }

  const mergeRiskEscalationReasons = [floor];
  const ownerRelease = {
    valid: true,
    source: "owner-release-command" as const,
    actorLogin: "owner",
    matchedSha: HEAD_SHA,
    reason: "released by owner",
  };
  const released = classify({ mergeRiskEscalationReasons, ownerRelease });
  assert.equal(released.mergeRiskHold, false);
  assert.equal(released.ownerReleased, true);
  assert.equal(released.verifyHold, false);
  assert.equal(released.pipelineOutcome, "pass");
  assert.equal(released.shouldSetFailed, false);
  assert.ok(released.advisoryReasons.includes(ownerRelease.reason));

  for (const receipt of [
    { valid: false, reason: "no valid SHA-bound owner release receipt found" },
    { ...ownerRelease, matchedSha: "b".repeat(40) },
  ]) {
    assert.equal(
      assertHeld({ mergeRiskEscalationReasons, ownerRelease: receipt }).ownerReleased,
      false,
    );
  }
});

test("a prior release never clears a fresh review, including another error in the same review", () => {
  const ownerRelease = {
    valid: true,
    matchedSha: HEAD_SHA,
    reason: "released by owner",
  };
  const review = (verdict: string) => ({
    [partitionId]: {
      data: {
        ...passingReview[partitionId].data,
        verdict,
        findings: [{ severity: "error", message: "Different error in this review" }],
      },
    },
  });
  const reduce = (code: string, security: string) =>
    reducePrPipelineVerdicts({
      ...basePass,
      mergeRiskEscalated: false,
      ownerRelease,
      ...(code ? { codeVerdictsByPartition: review(code) } : {}),
      ...(security ? { securityVerdictsByPartition: review(security) } : {}),
    }).pipelineOutcome;
  assert.equal(reduce("", "escalate"), "hold");
  assert.equal(reduce("escalate", ""), "hold");
  assert.equal(reduce("", "fail"), "fail");
  assert.equal(reduce("changes-requested", ""), "fail");
});
