import assert from "node:assert/strict";
import test from "node:test";

import { reducePrPipelineVerdicts, verifyOwnerReleaseReceipt } from "../src/index.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

test("cross-capability owner-release verification clears HOLD_PATH_FLOOR deadlock only for matching headSha", () => {
  const validRelease = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerIds: [101],
    holdCreatedAt: "2026-12-25T18:00:00Z",
    comments: [
      {
        authorId: 101,
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
  });
  assert.equal(validRelease.valid, true);

  const baseVerdict = {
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
          partition_id: "p1",
          coverage_mode: "full" as const,
          files_reviewed: [".github/workflows/_pr-run-checks.yml"],
          findings: [],
        },
      },
    },
    securityVerdictsByPartition: {
      p1: {
        data: {
          verdict: "pass",
          head_sha: HEAD_SHA,
          partition_id: "p1",
          coverage_mode: "full" as const,
          files_reviewed: [".github/workflows/_pr-run-checks.yml"],
          findings: [],
        },
      },
    },
    specResult: "skipped",
    mergeRiskEscalated: true,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/_pr-run-checks.yml)"],
  };

  const cleared = reducePrPipelineVerdicts({
    ...baseVerdict,
    ownerRelease: validRelease,
  });
  assert.equal(cleared.mergeRiskHold, false);
  assert.equal(cleared.verifyHold, false);
  assert.equal(cleared.pipelineOutcome, "pass");
  assert.equal(cleared.shouldSetFailed, false);

  const staleRelease = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerIds: [101],
    holdCreatedAt: "2026-12-25T18:00:00Z",
    comments: [
      {
        authorId: 101,
        authorLogin: "owner",
        body: `/release-hold ${"f".repeat(40)}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
  });
  const held = reducePrPipelineVerdicts({
    ...baseVerdict,
    ownerRelease: staleRelease,
  });
  assert.equal(held.mergeRiskHold, true);
  assert.equal(held.pipelineOutcome, "hold");
});
