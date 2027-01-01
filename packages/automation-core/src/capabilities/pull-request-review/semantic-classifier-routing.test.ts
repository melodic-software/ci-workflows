import assert from "node:assert/strict";
import test from "node:test";

import { reducePrPipelineVerdicts } from "./verdict-reducer.ts";

const HEAD_SHA = "a".repeat(40);
const PARTITIONS = [{ id: "01", partitionId: "partition-01", requiredFilesReviewed: ["src/a.ts"] }];
const PASS_VERDICT = {
  "01": {
    leg: "primary",
    data: {
      head_sha: HEAD_SHA,
      partition_id: "partition-01",
      coverage_mode: "full",
      files_reviewed: ["src/a.ts"],
      verdict: "pass",
      findings: [],
    },
  },
};

test("reducePrPipelineVerdicts treats advisory semantic classifier as non-blocking and holds an enforcing one until the owner releases it", () => {
  const advisory = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: PARTITIONS,
    expectedCoverageMode: "full",
    codeVerdictsByPartition: PASS_VERDICT,
    securityVerdictsByPartition: PASS_VERDICT,
    semanticClassifierOutcome: {
      mode: "advisory",
      status: "advisory-hold",
      humanReviewRequired: true,
      axis: "design-change",
      confidence: 0.85,
      scopeDeltaChanged: true,
      policySelfEdit: false,
      breakGlassApplied: false,
      reason: "Changes public capability contract",
    },
  });
  assert.equal(advisory.pipelineOutcome, "pass");
  assert.equal(advisory.verifyHold, false);
  assert.equal(advisory.advisoryReasons.length, 1);
  assert.match(advisory.advisoryReasons[0] ?? "", /advisory semantic-classifier/u);

  const enforcingParams = {
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: PARTITIONS,
    expectedCoverageMode: "full",
    codeVerdictsByPartition: PASS_VERDICT,
    securityVerdictsByPartition: PASS_VERDICT,
    semanticClassifierOutcome: {
      mode: "enforcing",
      status: "hold",
      humanReviewRequired: true,
      axis: "security-critical",
      confidence: 0.92,
      scopeDeltaChanged: true,
      policySelfEdit: true,
      breakGlassApplied: false,
      reason:
        "semantic classifier flagged security-critical (confidence=0.92): drops a review rule",
    },
  } as const;
  const enforcing = reducePrPipelineVerdicts(enforcingParams);
  assert.equal(enforcing.pipelineOutcome, "hold");
  assert.equal(enforcing.verifyHold, true);
  assert.equal(enforcing.shouldSetFailed, true);
  assert.match(enforcing.holdReasons[0] ?? "", /drops a review rule/u);

  const release = (matchedSha: string) =>
    reducePrPipelineVerdicts({
      ...enforcingParams,
      ownerRelease: { valid: true, matchedSha, reason: "released by owner" },
    });
  assert.equal(release("b".repeat(40)).pipelineOutcome, "hold");
  const released = release(HEAD_SHA);
  assert.equal(released.pipelineOutcome, "pass");
  assert.match(released.advisoryReasons[0] ?? "", /drops a review rule/u);

  const refused = {
    ...enforcingParams,
    semanticClassifierOutcome: {
      ...enforcingParams.semanticClassifierOutcome,
      status: "waiting",
      reason: "the merge risk check stopped at a limit",
      refusal: { resetsAt: null, failureClasses: ["rate-limit"] },
    },
  } as const;
  assert.equal(reducePrPipelineVerdicts(refused).pipelineOutcome, "waiting");
  const releasedRefusal = reducePrPipelineVerdicts({
    ...refused,
    ownerRelease: { valid: true, matchedSha: HEAD_SHA, reason: "released by owner" },
  });
  assert.equal(releasedRefusal.pipelineOutcome, "pass");
  assert.equal(releasedRefusal.waiting, undefined);
  assert.match(releasedRefusal.advisoryReasons[0] ?? "", /stopped at a limit/u);
});

test("a break-glass note from the semantic classifier stays visible and doesn't hold", () => {
  const reduced = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: PARTITIONS,
    expectedCoverageMode: "full",
    codeVerdictsByPartition: PASS_VERDICT,
    securityVerdictsByPartition: PASS_VERDICT,
    semanticClassifierOutcome: {
      mode: "enforcing",
      status: "pass",
      humanReviewRequired: true,
      axis: "security-critical",
      confidence: 0.92,
      scopeDeltaChanged: true,
      policySelfEdit: false,
      breakGlassApplied: true,
      reason: "restores a broken gate",
    },
  });
  assert.equal(reduced.pipelineOutcome, "pass");
  assert.equal(reduced.mergeRiskHold, false);
  assert.deepEqual(reduced.advisoryReasons, [
    "[break-glass semantic-classifier] restores a broken gate",
  ]);
});
