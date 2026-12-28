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

const ownerRelease = { valid: true, matchedSha: HEAD_SHA, reason: "released by owner" };
const review = (verdict: string, severity = "error") => ({
  [partitionId]: {
    data: {
      ...passingReview[partitionId].data,
      verdict,
      findings: [{ severity, message: "Different finding in this review" }],
    },
  },
});

test("a prior release never clears a fresh blocking finding", () => {
  const reduce = (code: string, security: string, severity = "error") =>
    reducePrPipelineVerdicts({
      ...basePass,
      ownerRelease,
      ...(code ? { codeVerdictsByPartition: review(code) } : {}),
      ...(security ? { securityVerdictsByPartition: review(security, severity) } : {}),
    }).pipelineOutcome;
  assert.equal(reduce("", "escalate"), "hold");
  assert.equal(reduce("", "escalate", "critical"), "hold");
  assert.equal(reduce("escalate", ""), "hold");
  assert.equal(reduce("", "fail"), "fail");
  assert.equal(reduce("changes-requested", ""), "fail");
});

test("a warnings-only security escalation is advisory with or without an owner release", () => {
  const warned = {
    ...basePass,
    securityVerdictsByPartition: review("escalate", "warning"),
  };
  for (const options of [{}, { ownerRelease }, { ownerRelease, dependabotTier: "review" }]) {
    const result = reducePrPipelineVerdicts({ ...warned, ...options });
    assert.equal(result.pipelineOutcome, "pass");
    assert.equal(result.securityVerdict, "pass");
    assert.match(result.advisoryReasons.join(), /security-review.*advisory/u);
  }
});
