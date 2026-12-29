import assert from "node:assert/strict";
import test from "node:test";

import { reducePrPipelineVerdicts } from "./index.ts";
import { HEAD_SHA } from "./merge-risk-hold.fixture.ts";

const partitionId = "p1";
const workflowPath = ".github/workflows/deploy.yml";

type Finding = { readonly severity: string; readonly message: string };

const review = (verdict: string, findings: readonly Finding[] = []) => ({
  [partitionId]: {
    data: {
      verdict,
      head_sha: HEAD_SHA,
      partition_id: partitionId,
      coverage_mode: "full" as const,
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

const classifierAsksForPerson = {
  mode: "enforcing",
  status: "hold",
  humanReviewRequired: true,
  axis: "security-critical",
  confidence: 0.95,
  scopeDeltaChanged: false,
  policySelfEdit: false,
  breakGlassApplied: false,
  reason: "The change widens a permission.",
} as const;

test("a risk rating alone never holds a pull request whose reviews passed", () => {
  const { pipelineOutcome, holdReasons, advisoryReasons } = reduce({
    semanticClassifierOutcome: classifierAsksForPerson,
  });
  assert.equal(pipelineOutcome, "pass");
  assert.deepEqual(holdReasons, []);
  assert.ok(advisoryReasons.some((reason) => reason.includes(classifierAsksForPerson.reason)));
});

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
  assert.notEqual(reduce({ expectedCoverageMode: "risk-prioritized" }).pipelineOutcome, "pass");
});
