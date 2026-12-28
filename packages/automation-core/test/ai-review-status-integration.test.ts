import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  evaluateAiReviewStatus,
  evaluateMergeRiskPolicy,
  formatOwnerReleaseReceiptComment,
  reducePrPipelineVerdicts,
  verifyOwnerReleaseReceipt,
} from "../src/index.ts";

const HEAD_SHA = "1111111111111111111111111111111111111111";
const OWNER_ID = 153232337;

function cleanPartition(headSha: string) {
  return {
    partitions: [{ id: "0", partitionId: "p0", requiredFilesReviewed: ["src/app.ts"] }],
    codeVerdictsByPartition: {
      "0": {
        leg: "p0",
        data: {
          head_sha: headSha,
          partition_id: "p0",
          coverage_mode: "full",
          files_reviewed: ["src/app.ts"],
          verdict: "pass",
          findings: [],
          summary: "clean",
        },
      },
    },
    securityVerdictsByPartition: {
      "0": {
        leg: "p0",
        data: {
          head_sha: headSha,
          partition_id: "p0",
          coverage_mode: "full",
          files_reviewed: ["src/app.ts"],
          verdict: "pass",
          findings: [],
          summary: "clean",
        },
      },
    },
  } as const;
}

describe("ai-review-status cross-capability integration with pull-request-review and merge-risk-policy", () => {
  test("hold-critical from merge-risk-policy publishes failure, then SHA-bound owner release publishes success", () => {
    const policyHeld = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: {
        isSameRepo: true,
        authorId: OWNER_ID,
        authorLogin: "kyle-sexton",
        trustedOwnerIds: [OWNER_ID],
      },
      files: [{ filename: "infra/prod/main.tf", status: "modified" }],
      hunks: [
        {
          filename: "infra/prod/main.tf",
          addedLines: ['resource "azurerm_storage_account" "prod" {}'],
          removedLines: [],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
      codeVerdict: "pass",
      codeFindingsCount: 0,
    });
    assert.equal(policyHeld.tier, "hold-critical");

    const reducedHeld = reducePrPipelineVerdicts({
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      expectedCoverageMode: "full",
      isSameRepo: true,
      policyDecision: {
        tier: policyHeld.tier,
        holdRequired: policyHeld.holdRequired,
        digestRequired: policyHeld.digestRequired,
        ownerReleaseApplied: policyHeld.ownerReleaseApplied,
        reasons: policyHeld.reasons,
        advisoryNotes: policyHeld.advisoryNotes,
      },
      ...cleanPartition(HEAD_SHA),
    });
    assert.equal(reducedHeld.pipelineOutcome, "hold");

    const heldStatus = evaluateAiReviewStatus({
      headSha: HEAD_SHA,
      isSameRepo: true,
      pipelineOutcome: reducedHeld.pipelineOutcome,
      policyTier: reducedHeld.policyTier,
      mergeRiskHold: reducedHeld.mergeRiskHold,
      verifyHold: reducedHeld.verifyHold,
      holdReasons: reducedHeld.holdReasons,
      stages: {
        code: { verdict: "pass", provenance: reducedHeld.codeProvenance },
        security: { verdict: "pass", provenance: reducedHeld.securityProvenance },
      },
    });
    assert.equal(heldStatus.action, "publish");
    assert.equal(heldStatus.state, "failure");
    assert.equal(heldStatus.reasonCode, "hold-critical");

    const ownerRelease = verifyOwnerReleaseReceipt({
      expectedHeadSha: HEAD_SHA,
      trustedOwnerIds: [OWNER_ID],
      holdCreatedAt: "2026-12-26T00:00:00Z",
      comments: [
        {
          authorId: OWNER_ID,
          authorLogin: "kyle-sexton",
          body: formatOwnerReleaseReceiptComment(HEAD_SHA),
          createdAt: "2026-12-26T00:05:00Z",
          updatedAt: "2026-12-26T00:05:00Z",
        },
      ],
    });
    assert.equal(ownerRelease.valid, true);

    const releasedStatus = evaluateAiReviewStatus({
      headSha: HEAD_SHA,
      isSameRepo: true,
      pipelineOutcome: reducedHeld.pipelineOutcome,
      policyTier: reducedHeld.policyTier,
      mergeRiskHold: reducedHeld.mergeRiskHold,
      verifyHold: reducedHeld.verifyHold,
      ownerRelease,
      stages: {
        code: { verdict: "pass", provenance: reducedHeld.codeProvenance },
        security: { verdict: "pass", provenance: reducedHeld.securityProvenance },
      },
    });
    assert.equal(releasedStatus.action, "publish");
    assert.equal(releasedStatus.state, "success");
    assert.equal(releasedStatus.reasonCode, "owner-release-cleared");
  });

  test("allow-with-digest from merge-risk-policy publishes success with async digest note", () => {
    const policyDigest = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: {
        isSameRepo: true,
        authorId: OWNER_ID,
        authorLogin: "kyle-sexton",
        trustedOwnerIds: [OWNER_ID],
      },
      files: [{ filename: ".github/actions/demo/run.mjs", status: "modified" }],
      hunks: [
        {
          filename: ".github/actions/demo/run.mjs",
          addedLines: ["export const ok = true;"],
          removedLines: ["export const ok = false;"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
      codeVerdict: "pass",
      codeFindingsCount: 0,
    });
    assert.equal(policyDigest.tier, "allow-with-digest");

    const status = evaluateAiReviewStatus({
      headSha: HEAD_SHA,
      isSameRepo: true,
      policyTier: policyDigest.tier,
      mergeRiskHold: policyDigest.holdRequired,
      pipelineOutcome: "pass",
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "pass" },
      },
    });
    assert.equal(status.state, "success");
    assert.equal(status.reasonCode, "allow-with-digest");
  });
});
