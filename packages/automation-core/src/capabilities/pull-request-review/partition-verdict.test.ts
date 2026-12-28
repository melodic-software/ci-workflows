import assert from "node:assert/strict";
import test from "node:test";

import { reducePrPipelineVerdicts } from "./verdict-reducer.ts";
import type { CoverageMode, PartitionReviewPayload } from "./verdict-types.ts";

const LANES = ["code-review", "security-review"] as const;
const HEAD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const READ_FILE = "src/read.ts";
const UNREAD_FILE = "src/unread.ts";
const OTHER_PARTITION_ID = "p99";
const COVERAGE_MODE: CoverageMode = "full";
const OTHER_COVERAGE_MODE: CoverageMode = "risk-prioritized";
const PARTITION = {
  id: "01",
  partitionId: "p01",
  requiredFilesReviewed: [READ_FILE, UNREAD_FILE],
};
const COMPLETE_REVIEW = {
  head_sha: HEAD_SHA,
  partition_id: PARTITION.partitionId,
  coverage_mode: COVERAGE_MODE,
  verdict: "pass",
  findings: [],
};

function reduceReview(lane: (typeof LANES)[number], change: PartitionReviewPayload = {}) {
  const verdicts = { [PARTITION.partitionId]: { data: { ...COMPLETE_REVIEW, ...change } } };
  return reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: lane,
    runCodeReview: lane === "code-review",
    runSecurityReview: lane === "security-review",
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [PARTITION],
    expectedCoverageMode: COVERAGE_MODE,
    codeVerdictsByPartition: verdicts,
    securityVerdictsByPartition: verdicts,
  });
}

for (const lane of LANES) {
  const fix = lane === "code-review" ? "suggestion" : "remediation";
  const finding = {
    severity: "warning",
    message: "The placeholder is visible to users.",
    [fix]: "表示名を設定する",
  };

  test(`${lane}: a real warning can mention a placeholder`, () => {
    assert.equal(reduceReview(lane, { findings: [finding] }).pipelineOutcome, "pass");
  });

  for (const field of ["title", "message", "fix", fix]) {
    test(`${lane}: empty or placeholder ${field} fails a passing review`, () => {
      for (const text of ["placeholder", "", "  ", "…?!", " **ToDo** ", "TBD.", "n/a", "FIXME"]) {
        const reduced = reduceReview(lane, { findings: [finding, { ...finding, [field]: text }] });
        assert.equal(reduced.pipelineOutcome, "fail", text);
        assert.equal(reduced.shouldSetFailed, true);
        assert.deepEqual(
          reduced.findingsSummary.map(({ message }) => message),
          [finding.message],
        );
      }
    });
  }

  test(`${lane}: a complete passing review passes the pipeline`, () => {
    const reduced = reduceReview(lane);
    assert.equal(reduced.pipelineOutcome, "pass");
    assert.equal(reduced.shouldSetFailed, false);
    assert.deepEqual(reduced.failureReasons, []);
  });

  for (const [gap, change, reason] of [
    ["names another partition", { partition_id: OTHER_PARTITION_ID }, OTHER_PARTITION_ID],
    ["names another commit", { head_sha: OTHER_SHA }, OTHER_SHA],
    ["has the wrong coverage mode", { coverage_mode: OTHER_COVERAGE_MODE }, OTHER_COVERAGE_MODE],
  ] as const) {
    test(`${lane}: a passing review that ${gap} fails the pipeline`, () => {
      const reduced = reduceReview(lane, change);
      assert.equal(reduced.pipelineOutcome, "fail");
      assert.equal(reduced.shouldSetFailed, true);
      assert.equal(reduced.failureReasons.length, 1);
      assert.ok(reduced.failureReasons[0]?.includes(reason), reduced.failureReasons[0]);
    });
  }
}
