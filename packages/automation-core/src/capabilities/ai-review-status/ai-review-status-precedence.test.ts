import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH,
  evaluateAiReviewStatus,
  type ReviewStageVerdictsInput,
} from "./index.ts";

const SHA_A = "a".repeat(40);
const SHA_MG = "c".repeat(40);

const PASSING_STAGES: ReviewStageVerdictsInput = {
  code: { verdict: "pass", provenance: "claude-code" },
  security: { verdict: "pass", provenance: "claude-code" },
  spec: { verdict: "skip", skipKind: "stage-disabled", blocking: false },
};

describe("ai-review-status: hardened precedence and fail-closed invariants", () => {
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

    const passOutcomeWithoutStages = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      pipelineOutcome: "pass",
    });
    assert.equal(passOutcomeWithoutStages.state, "failure");
    assert.equal(passOutcomeWithoutStages.reasonCode, "unexpected-stage-skip");

    const exemptBotWithSecurityFail = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      exemptBot: { candidate: true, exemptBotVerified: true, botKind: "release-bot" },
      stages: { code: { verdict: "pass" }, security: { verdict: "fail" } },
    });
    assert.equal(exemptBotWithSecurityFail.state, "failure");
    assert.equal(exemptBotWithSecurityFail.reasonCode, "stage-failed");

    const exemptBotWithExplicitHold = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      mergeRiskHold: true,
      exemptBot: { candidate: true, exemptBotVerified: true, botKind: "release-bot" },
      stages: PASSING_STAGES,
    });
    assert.equal(exemptBotWithExplicitHold.state, "failure");
    assert.equal(exemptBotWithExplicitHold.reasonCode, "hold-critical");

    const invalidConfigFailClosed = evaluateAiReviewStatus(
      {
        headSha: SHA_A,
        isSameRepo: true,
        policyTier: "hold-critical",
        stages: PASSING_STAGES,
      },
      {
        holdState: "success" as unknown as "failure",
        retargetState: "success" as unknown as "pending",
        maxDescriptionLength: 500,
      },
    );
    assert.equal(invalidConfigFailClosed.state, "failure");
    assert.ok(invalidConfigFailClosed.description.length <= DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH);

    const misspelledNonCriticalPolicy = evaluateAiReviewStatus(
      {
        headSha: SHA_A,
        isSameRepo: true,
        policyTier: "allow",
        securitySensitive: false,
        degradation: { kind: "usage-limit" },
      },
      {
        nonCriticalPathDegradedPolicy: "fail_closed" as unknown as "fail-closed",
      },
    );
    assert.equal(misspelledNonCriticalPolicy.state, "failure");
    assert.equal(misspelledNonCriticalPolicy.reasonCode, "degraded-fail-closed");

    const disabledSecurityOnSensitive = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: true,
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "skip", skipKind: "stage-disabled" },
      },
    });
    assert.equal(disabledSecurityOnSensitive.state, "failure");
    assert.equal(disabledSecurityOnSensitive.reasonCode, "unexpected-stage-skip");

    const bothCoreDisabled = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      securitySensitive: false,
      stages: {
        code: { verdict: "skip", skipKind: "stage-disabled" },
        security: { verdict: "skip", skipKind: "stage-disabled" },
      },
    });
    assert.equal(bothCoreDisabled.state, "failure");
    assert.equal(bothCoreDisabled.reasonCode, "unexpected-stage-skip");

    const declaredDegradationWithPassingStages = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      securitySensitive: true,
      degradation: { kind: "usage-limit" },
      stages: PASSING_STAGES,
    });
    assert.equal(declaredDegradationWithPassingStages.state, "success");
    assert.equal(declaredDegradationWithPassingStages.reasonCode, "review-passed");

    const depCapWithMissingStages = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "allow",
      securitySensitive: false,
      dependabot: {
        isDependabot: true,
        commitsVerified: true,
        dailyReviewCount: 30,
      },
      stages: {
        code: { verdict: "missing" },
        security: { verdict: "missing" },
      },
    });
    assert.equal(depCapWithMissingStages.state, "success");
    assert.equal(depCapWithMissingStages.reasonCode, "dependabot-daily-limit-fail-open");

    const emptyRequestedStageIsFullReview = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      requestedStage: "" as unknown as "all",
      stages: PASSING_STAGES,
    });
    assert.equal(emptyRequestedStageIsFullReview.action, "publish");
    assert.equal(emptyRequestedStageIsFullReview.state, "success");

    const coreStagesAlwaysBlocking = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: {
        code: { verdict: "missing", blocking: false },
        security: { verdict: "missing", blocking: false },
      },
    });
    assert.equal(coreStagesAlwaysBlocking.state, "failure");
    assert.equal(coreStagesAlwaysBlocking.reasonCode, "unexpected-stage-skip");

    const nonBlockingSecurityFailStillFails = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "fail", blocking: false },
      },
    });
    assert.equal(nonBlockingSecurityFailStillFails.state, "failure");
    assert.equal(nonBlockingSecurityFailStillFails.reasonCode, "stage-failed");

    const omittedSecuritySensitiveSkipFailsClosed = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "skip", skipKind: "intentional-policy" },
      },
    });
    assert.equal(omittedSecuritySensitiveSkipFailsClosed.state, "failure");
    assert.equal(omittedSecuritySensitiveSkipFailsClosed.reasonCode, "unexpected-stage-skip");

    const criticalPathSkipSecurityFailsClosed = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      criticalPath: true,
      securitySensitive: false,
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "skip", skipKind: "intentional-policy" },
      },
    });
    assert.equal(criticalPathSkipSecurityFailsClosed.state, "failure");
    assert.equal(criticalPathSkipSecurityFailsClosed.reasonCode, "unexpected-stage-skip");

    const exemptBotDoesNotBypassHoldCritical = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      policyTier: "hold-critical",
      exemptBot: { candidate: true, exemptBotVerified: true, botKind: "release-bot" },
      stages: PASSING_STAGES,
    });
    assert.equal(exemptBotDoesNotBypassHoldCritical.state, "failure");
    assert.equal(exemptBotDoesNotBypassHoldCritical.reasonCode, "hold-critical");

    const specDefaultsBlockingWhenOmitted = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      stages: {
        code: { verdict: "pass" },
        security: { verdict: "pass" },
        spec: { verdict: "fail" },
      },
    });
    assert.equal(specDefaultsBlockingWhenOmitted.state, "failure");
    assert.equal(specDefaultsBlockingWhenOmitted.reasonCode, "stage-failed");

    const holdWithOwnerReleaseCannotPassWithoutStages = evaluateAiReviewStatus({
      headSha: SHA_A,
      isSameRepo: true,
      pipelineOutcome: "hold",
      mergeRiskHold: true,
      ownerRelease: { valid: true, matchedSha: SHA_A, actorLogin: "owner", reason: "approved" },
    });
    assert.equal(holdWithOwnerReleaseCannotPassWithoutStages.state, "failure");
    assert.equal(holdWithOwnerReleaseCannotPassWithoutStages.reasonCode, "unexpected-stage-skip");

    const criticalFailOpenDistinctReason = evaluateAiReviewStatus(
      {
        headSha: SHA_A,
        isSameRepo: true,
        policyTier: "hold-critical",
        securitySensitive: true,
        degradation: { kind: "service-outage" },
      },
      { criticalPathDegradedPolicy: "fail-open" },
    );
    assert.equal(criticalFailOpenDistinctReason.state, "success");
    assert.equal(criticalFailOpenDistinctReason.reasonCode, "degraded-critical-fail-open");
  });
});
