import assert from "node:assert/strict";
import test from "node:test";

import { reducePrPipelineVerdicts } from "./index.ts";
import { HEAD_SHA } from "./merge-risk-hold.fixture.ts";

const partitionId = "p1";
const workflowPath = ".github/workflows/deploy.yml";

type Finding = { readonly severity: string; readonly message: string };

const review = (
  verdict: string,
  findings: readonly Finding[] = [],
  coverageMode: "full" | "risk-prioritized" = "full",
) => ({
  [partitionId]: {
    data: {
      verdict,
      head_sha: HEAD_SHA,
      partition_id: partitionId,
      coverage_mode: coverageMode,
      files_reviewed: [workflowPath],
      findings: findings.map((finding) => ({ ...finding, path: workflowPath, line: 1 })),
    },
  },
});

const reduce = (overrides: Partial<Parameters<typeof reducePrPipelineVerdicts>[0]> = {}) =>
  reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [{ id: "1", partitionId, requiredFilesReviewed: [workflowPath] }],
    expectedCoverageMode: "full",
    codeVerdictsByPartition: review("pass"),
    securityVerdictsByPartition: review("pass"),
    ...overrides,
  });

const blockingFinding = [{ severity: "error", message: "The job can write to every repository." }];

test("a failed review still blocks", () => {
  for (const failed of [
    { codeVerdictsByPartition: review("changes-requested", blockingFinding) },
    { securityVerdictsByPartition: review("fail", blockingFinding) },
    { securityVerdictsByPartition: {} },
  ]) {
    assert.equal(reduce(failed).pipelineOutcome, "fail");
  }
});

test("a reviewer that asks for a person still holds", () => {
  const { pipelineOutcome, mergeRiskHold, holdReasons } = reduce({
    securityVerdictsByPartition: review("escalate", blockingFinding),
  });
  assert.equal(pipelineOutcome, "hold");
  assert.equal(mergeRiskHold, true);
  assert.deepEqual(holdReasons, ["security-review asked for a person to decide"]);
});

test("a review that did not see every file in full still holds", () => {
  const partial = review("pass", [], "risk-prioritized");
  const { pipelineOutcome, holdReasons } = reduce({
    expectedCoverageMode: "risk-prioritized",
    codeVerdictsByPartition: partial,
    securityVerdictsByPartition: partial,
  });
  assert.equal(pipelineOutcome, "hold");
  assert.match(holdReasons.join("\n"), /risk-prioritized/u);
});

test("a protected file that no reviewer was shown holds until the owner releases it", () => {
  const unseenProtectedFileReason = `no reviewer was shown all of '${workflowPath}'`;
  const held = reduce({ unseenProtectedFileReason });
  assert.equal(held.pipelineOutcome, "hold");
  assert.equal(held.mergeRiskHold, true);
  assert.deepEqual(held.holdReasons, [unseenProtectedFileReason]);
  const ownerRelease = { valid: true, matchedSha: HEAD_SHA, reason: "released by owner" };
  assert.equal(reduce({ unseenProtectedFileReason, ownerRelease }).pipelineOutcome, "pass");
});
