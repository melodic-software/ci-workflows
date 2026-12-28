import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  createRecordingPublisher,
  PASSING_STAGES,
  SHA_A,
  SHA_B,
} from "./ai-review-status.fixture.ts";
import {
  DEFAULT_DEPENDABOT_DAILY_LIMIT,
  evaluateAiReviewStatus,
  publishAiReviewStatus,
} from "./index.ts";

describe("ai-review-status: edge case 4 — Dependabot", () => {
  test("publishes success for verified low-risk auto-skip and fails closed if unverified or critical", () => {
    const lowRisk = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        outcome: "low-risk-auto-skip",
      },
    });
    assert.equal(lowRisk.state, "success");
    assert.equal(lowRisk.reasonCode, "dependabot-low-risk-skip");

    const unverified = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      dependabot: {
        isDependabot: true,
        commitsVerified: false,
        outcome: "low-risk-auto-skip",
      },
    });
    assert.equal(unverified.state, "failure");
    assert.equal(unverified.reasonCode, "dependabot-commits-unverified");

    const criticalLowRisk = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: true,
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        outcome: "low-risk-auto-skip",
      },
    });
    assert.equal(criticalLowRisk.state, "failure");
    assert.equal(criticalLowRisk.reasonCode, "dependabot-critical-hold");
  });

  test("handles Dependabot switch-off: success for non-critical, failure for critical", () => {
    const nonCritical = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: false,
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        outcome: "switch-off",
      },
    });
    assert.equal(nonCritical.state, "success");
    assert.equal(nonCritical.reasonCode, "dependabot-switch-off");
    assert.match(nonCritical.description, /switch off/iu);

    const critical = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: true,
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        outcome: "switch-off",
      },
    });
    assert.equal(critical.state, "failure");
    assert.equal(critical.reasonCode, "dependabot-switch-off-critical");
  });

  test("handles Dependabot daily 30-review quota limit: fail-open non-critical, fail-closed critical", () => {
    const nonCriticalByCount = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        dailyReviewCount: DEFAULT_DEPENDABOT_DAILY_LIMIT,
      },
    });
    assert.equal(nonCriticalByCount.state, "success");
    assert.equal(nonCriticalByCount.reasonCode, "dependabot-daily-limit-fail-open");

    const criticalByOutcome = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: true,
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        outcome: "daily-limit-reached",
      },
    });
    assert.equal(criticalByOutcome.state, "failure");
    assert.equal(criticalByOutcome.reasonCode, "dependabot-daily-limit-critical");
  });
});

describe("ai-review-status: edge case 5 — retargeted PR", () => {
  test("detects base-ref mismatch and publishes pending (or configured failure), never success", () => {
    const retargeted = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      reviewedBaseRef: "feature/integration",
      currentBaseRef: "main",
      stages: PASSING_STAGES,
      pipelineOutcome: "pass",
    });
    assert.equal(retargeted.action, "publish");
    assert.equal(retargeted.state, "pending");
    assert.equal(retargeted.reasonCode, "base-ref-retargeted");
    assert.equal(retargeted.requiresFreshReview, true);
    assert.match(retargeted.description, /feature\/integration -> main/u);

    const failMode = evaluateAiReviewStatus(
      {
        headSha: SHA_A,
        isSameRepo: true,
        retargetedWithoutReview: true,
        currentBaseRef: "main",
        stages: PASSING_STAGES,
      },
      { retargetState: "failure" },
    );
    assert.equal(failMode.state, "failure");
    assert.equal(failMode.reasonCode, "base-ref-retargeted");
  });
});

describe("ai-review-status: edge case 6 — already reviewed (partial manual review and idempotent retry)", () => {
  test("refuses to satisfy AI Review from a single-stage manual review", () => {
    const singleStage = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      triggerKind: "manual-dispatch",
      requestedStage: "code-review",
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "skip", skipKind: "stage-disabled" },
      },
      pipelineOutcome: "pass",
    });
    assert.equal(singleStage.action, "skip");
    assert.equal(singleStage.state, null);
    assert.equal(singleStage.reasonCode, "partial-single-stage-review");
    assert.equal(singleStage.requiresFreshReview, true);

    const pendingMode = evaluateAiReviewStatus(
      {
        headSha: SHA_A,
        isSameRepo: true,
        executionScope: "single-stage",
        stages: PASSING_STAGES,
      },
      { partialManualReviewPolicy: "pending" },
    );
    assert.equal(pendingMode.action, "publish");
    assert.equal(pendingMode.state, "pending");
    assert.equal(pendingMode.reasonCode, "partial-single-stage-review");
  });

  test("retries idempotently when a prior status post failed on the same headSha", async () => {
    const { publisher, requests } = createRecordingPublisher();
    const result = await publishAiReviewStatus({
      input: {
        headSha: SHA_A,
        isSameRepo: true,
        triggerKind: "status-retry",
        priorStatusAttemptFailed: true,
        stages: PASSING_STAGES,
        pipelineOutcome: "pass",
      },
      publisher,
    });
    assert.equal(result.decision.action, "publish");
    assert.equal(result.decision.state, "success");
    assert.equal(result.decision.idempotentRetry, true);
    assert.equal(result.receipts.length, 1);
    assert.equal(requests[0]?.sha, SHA_A);
    assert.equal(requests[0]?.state, "success");
  });
});

describe("ai-review-status: edge case 7 — drafts made ready and unblock lane", () => {
  test("does not lock a stale success status while draft (skip default, pending configurable)", () => {
    const skippedDraft = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      isDraft: true,
      stages: PASSING_STAGES,
    });
    assert.equal(skippedDraft.action, "skip");
    assert.equal(skippedDraft.state, null);
    assert.equal(skippedDraft.reasonCode, "draft-pr");

    const pendingDraft = evaluateAiReviewStatus(
      {
        headSha: SHA_A,
        isSameRepo: true,
        isDraft: true,
      },
      { draftMode: "pending" },
    );
    assert.equal(pendingDraft.action, "publish");
    assert.equal(pendingDraft.state, "pending");
    assert.equal(pendingDraft.reasonCode, "draft-pr");
  });

  test("skips superseded commit SHA and cleanly evaluates new commit pushed by unblock lane", () => {
    const staleCommit = evaluateAiReviewStatus({
      headSha: SHA_A,
      supersededByHeadSha: SHA_B,
      isSameRepo: true,
      stages: PASSING_STAGES,
    });
    assert.equal(staleCommit.action, "skip");
    assert.equal(staleCommit.reasonCode, "head-sha-superseded");

    const unblockCommit = evaluateAiReviewStatus({
      headSha: SHA_B,
      isSameRepo: true,
      isDraft: false,
      stages: PASSING_STAGES,
      pipelineOutcome: "pass",
    });
    assert.equal(unblockCommit.action, "publish");
    assert.equal(unblockCommit.state, "success");
    assert.deepEqual(unblockCommit.targets, [{ sha: SHA_B, kind: "pull-request" }]);
  });
});
