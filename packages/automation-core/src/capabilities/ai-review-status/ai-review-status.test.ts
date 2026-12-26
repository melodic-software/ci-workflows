import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  AUTOMATION_OFF_PROVENANCE,
  boundDescription,
  type CommitStatusPublicationReceipt,
  type CommitStatusPublicationRequest,
  type CommitStatusPublisher,
  DEFAULT_AI_REVIEW_STATUS_CONTEXT,
  DEFAULT_DEPENDABOT_DAILY_LIMIT,
  DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH,
  DEGRADED_DETERMINISTIC_PROVENANCE,
  evaluateAiReviewStatus,
  publishAiReviewStatus,
  type ReviewStageVerdictsInput,
} from "./index.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_MG = "c".repeat(40);

const PASSING_STAGES: ReviewStageVerdictsInput = {
  code: { verdict: "pass", provenance: "claude-code" },
  security: { verdict: "pass", provenance: "claude-code" },
  spec: { verdict: "skip", skipKind: "stage-disabled", blocking: false },
};

function createRecordingPublisher() {
  const requests: CommitStatusPublicationRequest[] = [];
  const publisher: CommitStatusPublisher = {
    async publishStatus(request) {
      requests.push(request);
      return {
        published: true,
        sha: request.sha,
        state: request.state,
        context: request.context,
        id: `status-${requests.length}`,
      } satisfies CommitStatusPublicationReceipt;
    },
  };
  return { publisher, requests };
}

describe("ai-review-status: edge case 1 — per-stage verdicts and skipped stages", () => {
  test("passes when all required stages pass and docs-only security skip is intentional", () => {
    const decision = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: false,
      pipelineOutcome: "pass",
      stages: {
        code: { verdict: "pass", provenance: "claude-code" },
        security: {
          verdict: "skip",
          skipKind: "intentional-policy",
          skipReason: "docs-only low-risk change",
        },
        spec: { verdict: "skip", skipKind: "stage-disabled", blocking: false },
      },
    });
    assert.equal(decision.action, "publish");
    assert.equal(decision.state, "success");
    assert.equal(decision.reasonCode, "review-passed");
    assert.equal(decision.context, DEFAULT_AI_REVIEW_STATUS_CONTEXT);
  });

  test("fails closed on unexpected/error stage skip even when coarse pipelineOutcome is pass", () => {
    const decision = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: false,
      pipelineOutcome: "pass",
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "skip", skipKind: "unexpected" },
      },
    });
    assert.equal(decision.action, "publish");
    assert.equal(decision.state, "failure");
    assert.equal(decision.reasonCode, "unexpected-stage-skip");
    assert.equal(decision.requiresFreshReview, true);
  });

  test("fails closed on unexplained skip (missing skipKind) or missing stage verdict", () => {
    const unexplained = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      pipelineOutcome: "pass",
      stages: {
        code: { verdict: "skip" },
        security: { verdict: "pass" },
      },
    });
    assert.equal(unexplained.state, "failure");
    assert.equal(unexplained.reasonCode, "unexpected-stage-skip");

    const missing = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      pipelineOutcome: "pass",
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "missing" },
      },
    });
    assert.equal(missing.state, "failure");
    assert.equal(missing.reasonCode, "unexpected-stage-skip");
  });

  test("fails closed when security stage claims intentional-policy skip while securitySensitive is true", () => {
    const decision = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: true,
      pipelineOutcome: "pass",
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "skip", skipKind: "intentional-policy" },
      },
    });
    assert.equal(decision.state, "failure");
    assert.equal(decision.reasonCode, "unexpected-stage-skip");
  });

  test("fails when a blocking stage fails even if coarse pipelineOutcome says pass", () => {
    const decision = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      pipelineOutcome: "pass",
      stages: {
        code: { verdict: "changes-requested" },
        security: { verdict: "pass" },
      },
    });
    assert.equal(decision.state, "failure");
    assert.equal(decision.reasonCode, "stage-failed");
  });

  test("treats non-blocking advisory spec failure as pass while blocking spec failure fails", () => {
    const advisory = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "pass" },
        spec: { verdict: "fail", blocking: false },
      },
    });
    assert.equal(advisory.state, "success");

    const blocking = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "pass" },
        spec: { verdict: "fail", blocking: true },
      },
    });
    assert.equal(blocking.state, "failure");
    assert.equal(blocking.reasonCode, "stage-failed");
  });
});

describe("ai-review-status: edge case 2 — hold-critical vs allow-with-digest and owner release", () => {
  test("publishes failure for hold-critical without owner release and holds again on re-review", () => {
    const first = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: PASSING_STAGES,
      policyTier: "hold-critical",
      mergeRiskHold: true,
      holdReasons: ["touches irreversible live-prod/IaC path(s)"],
    });
    assert.equal(first.action, "publish");
    assert.equal(first.state, "failure");
    assert.equal(first.reasonCode, "hold-critical");
    assert.match(first.description, /hold-critical/u);

    const reReviewedWithoutRelease = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: PASSING_STAGES,
      policyTier: "hold-critical",
      mergeRiskHold: true,
    });
    assert.equal(reReviewedWithoutRelease.state, "failure");
    assert.equal(reReviewedWithoutRelease.reasonCode, "hold-critical");
  });

  test("publishes success on same SHA when verified SHA-bound owner release clears hold-critical", () => {
    const decision = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: PASSING_STAGES,
      policyTier: "hold-critical",
      mergeRiskHold: true,
      ownerRelease: {
        valid: true,
        source: "owner-release-command",
        actorLogin: "kyle-sexton",
        matchedSha: SHA_A,
        reason: `merge-risk hold released by owner (kyle-sexton) for ${SHA_A.slice(0, 7)}`,
      },
    });
    assert.equal(decision.action, "publish");
    assert.equal(decision.state, "success");
    assert.equal(decision.reasonCode, "owner-release-cleared");
    assert.match(decision.description, /kyle-sexton/u);
  });

  test("refuses owner release bound to a stale SHA and refuses releasing a hard security failure", () => {
    const staleSha = evaluateAiReviewStatus({
      headSha: SHA_B,
      isSameRepo: true,
      stages: PASSING_STAGES,
      policyTier: "hold-critical",
      mergeRiskHold: true,
      ownerRelease: {
        valid: true,
        source: "owner-review-approval",
        actorLogin: "kyle-sexton",
        matchedSha: SHA_A,
        reason: "released earlier commit",
      },
    });
    assert.equal(staleSha.state, "failure");
    assert.equal(staleSha.reasonCode, "hold-critical");

    const hardSecFail = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "fail" },
      },
      policyTier: "hold-critical",
      ownerRelease: {
        valid: true,
        source: "owner-release-command",
        actorLogin: "kyle-sexton",
        matchedSha: SHA_A,
        reason: "owner release",
      },
    });
    assert.equal(hardSecFail.state, "failure");
    assert.equal(hardSecFail.reasonCode, "stage-failed");
  });

  test("publishes success with digest description for allow-with-digest", () => {
    const decision = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: PASSING_STAGES,
      policyTier: "allow-with-digest",
      mergeRiskHold: false,
    });
    assert.equal(decision.action, "publish");
    assert.equal(decision.state, "success");
    assert.equal(decision.reasonCode, "allow-with-digest");
    assert.match(decision.description, /digest/iu);
  });

  test("supports configurable holdState pending when repository configures it", () => {
    const decision = evaluateAiReviewStatus(
      {
        headSha: SHA_A,
        isSameRepo: true,
        stages: PASSING_STAGES,
        policyTier: "hold-critical",
      },
      { holdState: "pending" },
    );
    assert.equal(decision.state, "pending");
    assert.equal(decision.reasonCode, "hold-critical");
  });
});

describe("ai-review-status: edge case 3 — exempt bots strict verification", () => {
  test("publishes success ONLY when exemptBotVerified is strictly true", () => {
    const verified = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      exemptBot: {
        candidate: true,
        botKind: "release-bot",
        rawLogin: "melodic-release[bot]",
        exemptBotVerified: true,
        verificationReason: "verified release-bot actor and release/ branch",
      },
    });
    assert.equal(verified.action, "publish");
    assert.equal(verified.state, "success");
    assert.equal(verified.reasonCode, "exempt-bot-verified");
  });

  test("fails closed when exempt bot matched only by raw login string without strict verification", () => {
    const unverified = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      exemptBot: {
        candidate: true,
        botKind: "standards-sync-bot",
        rawLogin: "melodic-standards-sync[bot]",
        exemptBotVerified: false,
      },
    });
    assert.equal(unverified.action, "publish");
    assert.equal(unverified.state, "failure");
    assert.equal(unverified.reasonCode, "exempt-bot-unverified");
    assert.equal(unverified.requiresFreshReview, true);
  });
});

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

describe("ai-review-status: edge case 8 — forks and untrusted authors", () => {
  test("never publishes success for fork PRs or untrusted authors (returns action: skip)", async () => {
    const { publisher, requests } = createRecordingPublisher();
    const forkResult = await publishAiReviewStatus({
      input: {
        headSha: SHA_A,
        isSameRepo: false,
        stages: PASSING_STAGES,
        pipelineOutcome: "pass",
        exemptBot: { candidate: true, exemptBotVerified: true },
      },
      publisher,
    });
    assert.equal(forkResult.decision.action, "skip");
    assert.equal(forkResult.decision.state, null);
    assert.equal(forkResult.decision.reasonCode, "untrusted-fork-or-author");
    assert.equal(forkResult.receipts.length, 0);
    assert.equal(requests.length, 0);

    const untrustedAuthor = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      authorTrusted: false,
      stages: PASSING_STAGES,
    });
    assert.equal(untrustedAuthor.action, "skip");
    assert.equal(untrustedAuthor.reasonCode, "untrusted-fork-or-author");
  });
});

describe("ai-review-status: edge case 9 — merge queue (merge_group)", () => {
  test("propagates verified PR head status onto mergeGroupHeadSha", async () => {
    const { publisher, requests } = createRecordingPublisher();
    const result = await publishAiReviewStatus({
      input: {
        headSha: SHA_A,
        isSameRepo: true,
        triggerKind: "merge-group",
        mergeGroup: {
          headSha: SHA_MG,
          verifiedPrHeadSha: SHA_A,
          verifiedPrStatusState: "success",
        },
      },
      publisher,
    });
    assert.equal(result.decision.action, "publish");
    assert.equal(result.decision.state, "success");
    assert.equal(result.decision.reasonCode, "merge-group-propagated");
    assert.deepEqual(result.decision.targets, [{ sha: SHA_MG, kind: "merge-group" }]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.sha, SHA_MG);
  });

  test("fails closed on merge_group SHA mismatch and never upgrades a failing PR status", () => {
    const mismatch = evaluateAiReviewStatus({
      headSha: SHA_B,
      isSameRepo: true,
      mergeGroup: {
        headSha: SHA_MG,
        verifiedPrHeadSha: SHA_A,
        verifiedPrStatusState: "success",
      },
    });
    assert.equal(mismatch.state, "failure");
    assert.equal(mismatch.reasonCode, "merge-group-sha-mismatch");
    assert.deepEqual(mismatch.targets, [{ sha: SHA_MG, kind: "merge-group" }]);

    const failingPr = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      mergeGroup: {
        headSha: SHA_MG,
        verifiedPrHeadSha: SHA_A,
        verifiedPrStatusState: "failure",
      },
    });
    assert.equal(failingPr.state, "failure");
    assert.equal(failingPr.reasonCode, "merge-group-propagated");
  });
});

describe("ai-review-status: edge case 10 — outage, usage-limit, and kill-switch degradation", () => {
  test("fails open on non-critical paths (allow / allow-with-digest) and fails closed on critical paths", () => {
    for (const kind of [
      "service-outage",
      "usage-limit",
      "kill-switch",
      "provider-disabled",
      "automation-off",
    ] as const) {
      const nonCritical = evaluateAiReviewStatus({
        headSha: SHA_A,
        isSameRepo: true,
        policyTier: "allow-with-digest",
        securitySensitive: false,
        degradation: { kind },
        stages: {
          code: { verdict: "skip", provenance: DEGRADED_DETERMINISTIC_PROVENANCE },
          security: { verdict: "skip", provenance: AUTOMATION_OFF_PROVENANCE },
        },
      });
      assert.equal(nonCritical.state, "success", `${kind} non-critical must fail open`);
      assert.equal(nonCritical.reasonCode, "degraded-non-critical-fail-open");

      const critical = evaluateAiReviewStatus({
        headSha: SHA_A,
        isSameRepo: true,
        policyTier: "hold-critical",
        securitySensitive: true,
        degradation: { kind },
        stages: {
          code: { verdict: "skip", provenance: DEGRADED_DETERMINISTIC_PROVENANCE },
          security: { verdict: "skip", provenance: DEGRADED_DETERMINISTIC_PROVENANCE },
        },
      });
      assert.equal(critical.state, "failure", `${kind} critical must fail closed`);
      assert.equal(critical.reasonCode, "degraded-critical-fail-closed");
    }
  });

  test("never masks a real stage failure during degradation and honors dryRun + custom context/targetUrl", async () => {
    const maskedAttempt = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      securitySensitive: false,
      degradation: { kind: "usage-limit" },
      stages: {
        code: { verdict: "changes-requested" },
        security: { verdict: "skip", skipKind: "degraded" },
      },
    });
    assert.equal(maskedAttempt.state, "failure");
    assert.equal(maskedAttempt.reasonCode, "stage-failed");

    const { publisher, requests } = createRecordingPublisher();
    const dry = await publishAiReviewStatus({
      input: {
        headSha: SHA_A,
        isSameRepo: true,
        stages: PASSING_STAGES,
      },
      config: {
        context: "Custom AI Gate",
        targetUrl: "https://github.com/melodic-software/ci-workflows/actions/runs/123",
      },
      publisher,
      dryRun: true,
    });
    assert.equal(dry.decision.context, "Custom AI Gate");
    assert.equal(
      dry.decision.targetUrl,
      "https://github.com/melodic-software/ci-workflows/actions/runs/123",
    );
    assert.equal(dry.receipts.length, 0);
    assert.equal(requests.length, 0);

    const truncated = boundDescription("x".repeat(250), DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH);
    assert.equal(truncated.length, DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH);
    assert.ok(truncated.endsWith("..."));
  });

  test("skips cleanly when headSha is invalid", () => {
    const invalid = evaluateAiReviewStatus({
      headSha: "not-a-sha",
      isSameRepo: true,
      stages: PASSING_STAGES,
    });
    assert.equal(invalid.action, "skip");
    assert.equal(invalid.reasonCode, "invalid-head-sha");
  });

  test("hardened precedence: stage failures and pipeline fail beat Dependabot shortcuts, degradation, and owner release", () => {
    const depSecurityFail = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      securitySensitive: false,
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        outcome: "daily-limit-reached",
        dailyReviewCount: 30,
      },
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "fail" },
      },
    });
    assert.equal(depSecurityFail.state, "failure");
    assert.equal(depSecurityFail.reasonCode, "stage-failed");

    const ownerReleaseCannotClearPipelineFail = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "hold-critical",
      pipelineOutcome: "fail",
      ownerRelease: { valid: true, matchedSha: SHA_A, actorLogin: "owner", reason: "approved" },
      stages: PASSING_STAGES,
    });
    assert.equal(ownerReleaseCannotClearPipelineFail.state, "failure");
    assert.equal(ownerReleaseCannotClearPipelineFail.reasonCode, "pipeline-failed");

    const degradedDoesNotClearHold = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      verifyHold: true,
      pipelineOutcome: "hold",
      stages: {
        code: { verdict: "hold" },
        security: { verdict: "skip", skipKind: "degraded" },
      },
    });
    assert.equal(degradedDoesNotClearHold.state, "failure");
    assert.equal(degradedDoesNotClearHold.reasonCode, "hold-critical");

    const depOmittedCommitsVerified = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      dependabot: {
        isDependabot: true,
        outcome: "switch-off",
      },
    });
    assert.equal(depOmittedCommitsVerified.state, "failure");
    assert.equal(depOmittedCommitsVerified.reasonCode, "dependabot-commits-unverified");

    const depCriticalLowRiskReleased = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: true,
      ownerRelease: { valid: true, matchedSha: SHA_A, actorLogin: "owner", reason: "approved" },
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        outcome: "low-risk-auto-skip",
      },
    });
    assert.equal(depCriticalLowRiskReleased.state, "success");
    assert.equal(depCriticalLowRiskReleased.reasonCode, "owner-release-cleared");

    const mergeGroupOmittedHeadSha = evaluateAiReviewStatus({
      headSha: "",
      isSameRepo: true,
      triggerKind: "merge-group",
      mergeGroup: {
        headSha: SHA_MG,
        verifiedPrHeadSha: SHA_A,
        verifiedPrStatusState: "success",
      },
    });
    assert.equal(mergeGroupOmittedHeadSha.state, "failure");
    assert.equal(mergeGroupOmittedHeadSha.reasonCode, "merge-group-sha-mismatch");

    const unknownStageVerdict = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: {
        code: { verdict: "" as unknown as "pass" },
        security: { verdict: "pass" },
      },
    });
    assert.equal(unknownStageVerdict.state, "failure");
    assert.equal(unknownStageVerdict.reasonCode, "unexpected-stage-skip");

    const unknownPipelineOutcome = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      pipelineOutcome: "" as unknown as "pass",
    });
    assert.equal(unknownPipelineOutcome.state, "failure");
    assert.equal(unknownPipelineOutcome.reasonCode, "pipeline-failed");

    const unknownPolicyTier = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "hold_critical" as unknown as "hold-critical",
      stages: PASSING_STAGES,
    });
    assert.equal(unknownPolicyTier.state, "failure");
    assert.equal(unknownPolicyTier.reasonCode, "pipeline-failed");

    const unknownOutcomeBeatsDependabot = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      pipelineOutcome: "cancelled" as unknown as "pass",
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        outcome: "switch-off",
      },
    });
    assert.equal(unknownOutcomeBeatsDependabot.state, "failure");
    assert.equal(unknownOutcomeBeatsDependabot.reasonCode, "pipeline-failed");

    for (const outcome of ["low-risk-auto-skip", "switch-off", "daily-limit-reached"] as const) {
      for (const holdPatch of [
        { mergeRiskHold: true },
        { verifyHold: true },
        { pipelineOutcome: "hold" as const },
      ]) {
        const heldDep = evaluateAiReviewStatus({
          headSha: SHA_A,
          isSameRepo: true,
          policyTier: "allow",
          ...holdPatch,
          dependabot: {
            isDependabot: true,
            commitsVerified: true,
            outcome,
            dailyReviewCount: 30,
          },
          stages: PASSING_STAGES,
        });
        assert.equal(heldDep.state, "failure", `${outcome} must respect explicit hold`);
        assert.equal(heldDep.reasonCode, "hold-critical");
      }
    }

    const depCountWithCompletedStages = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      verifyHold: true,
      pipelineOutcome: "hold",
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        dailyReviewCount: 30,
      },
      stages: PASSING_STAGES,
    });
    assert.equal(depCountWithCompletedStages.state, "failure");
    assert.equal(depCountWithCompletedStages.reasonCode, "hold-critical");

    const advisoryDegradedSpecOnCritical = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      securitySensitive: true,
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "pass" },
        spec: { verdict: "skip", skipKind: "degraded", blocking: false },
      },
    });
    assert.equal(advisoryDegradedSpecOnCritical.state, "success");
    assert.equal(advisoryDegradedSpecOnCritical.reasonCode, "review-passed");

    const declaredOutageMissingNonCritical = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      securitySensitive: false,
      degradation: { kind: "service-outage", degradedStages: ["code", "security"] },
      stages: {
        code: { verdict: "missing" },
        security: { verdict: "missing" },
      },
    });
    assert.equal(declaredOutageMissingNonCritical.state, "success");
    assert.equal(declaredOutageMissingNonCritical.reasonCode, "degraded-non-critical-fail-open");

    const declaredOutageMissingCritical = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "hold-critical",
      securitySensitive: true,
      degradation: { kind: "service-outage", degradedStages: ["code", "security"] },
      stages: {
        code: { verdict: "missing" },
        security: { verdict: "missing" },
      },
    });
    assert.equal(declaredOutageMissingCritical.state, "failure");
    assert.equal(declaredOutageMissingCritical.reasonCode, "degraded-critical-fail-closed");
  });
});
