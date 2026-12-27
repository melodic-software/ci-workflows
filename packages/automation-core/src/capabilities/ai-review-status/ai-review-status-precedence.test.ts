import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { PASSING_STAGES, SHA_A, SHA_MG } from "./ai-review-status-precedence.fixture.ts";
import { evaluateAiReviewStatus } from "./index.ts";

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
  });
});
