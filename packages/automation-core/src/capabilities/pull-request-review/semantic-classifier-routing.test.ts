import assert from "node:assert/strict";
import test from "node:test";

import { reducePrPipelineVerdicts } from "./verdict-reducer.ts";

const HEAD_SHA = "a".repeat(40);
const PARTITIONS = [
  {
    id: "01",
    partitionId: "partition-01",
    requiredFilesReviewed: ["src/a.ts"],
  },
];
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

test("reducePrPipelineVerdicts treats advisory semantic classifier as non-blocking and enforcing as hold", () => {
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

  const enforcing = reducePrPipelineVerdicts({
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
      reason: "policySelfEdit: a session that did not write it merges it by hand",
    },
  });
  assert.equal(enforcing.pipelineOutcome, "hold");
  assert.equal(enforcing.verifyHold, true);
  assert.equal(enforcing.shouldSetFailed, true);
  assert.match(enforcing.holdReasons[0] ?? "", /policySelfEdit/u);
});
