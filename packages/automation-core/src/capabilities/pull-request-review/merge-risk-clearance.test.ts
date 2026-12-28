import assert from "node:assert/strict";
import test from "node:test";

import { reducePrPipelineVerdicts } from "./index.ts";
import { HEAD_SHA } from "./merge-risk-hold.fixture.ts";

const partitionId = "p1";
const quotaPath = "src/quota-label.ts";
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
};

test("a prior release never clears a fresh review, including another error in the same review", () => {
  const ownerRelease = {
    valid: true,
    matchedSha: HEAD_SHA,
    reason: "released by owner",
  };
  const review = (verdict: string, severity = "error") => ({
    [partitionId]: {
      data: {
        ...passingReview[partitionId].data,
        verdict,
        findings: [{ severity, message: "Different finding in this review" }],
      },
    },
  });
  const reduce = (code: string, security: string) =>
    reducePrPipelineVerdicts({
      ...basePass,
      ownerRelease,
      ...(code ? { codeVerdictsByPartition: review(code) } : {}),
      ...(security ? { securityVerdictsByPartition: review(security) } : {}),
    }).pipelineOutcome;
  assert.equal(reduce("", "escalate"), "hold");
  assert.equal(reduce("escalate", ""), "hold");
  assert.equal(reduce("", "fail"), "fail");
  assert.equal(reduce("changes-requested", ""), "fail");
  const warned = {
    ...basePass,
    ownerRelease,
    securityVerdictsByPartition: review("escalate", "warning"),
  };
  assert.equal(reducePrPipelineVerdicts(warned).pipelineOutcome, "hold");
  const dependabot = { ...warned, dependabotTier: "review" };
  assert.equal(reducePrPipelineVerdicts(dependabot).pipelineOutcome, "pass");
});
