import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { PASSING_STAGES, SHA_A } from "./ai-review-status-precedence.fixture.ts";
import { DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH, evaluateAiReviewStatus } from "./index.ts";

describe("ai-review-status: hardened precedence and fail-closed invariants", () => {
  test("invalid policies and omitted reviews fail closed", () => {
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
