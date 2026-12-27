import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { PASSING_STAGES, SHA_A, SHA_B } from "./ai-review-status.fixture.ts";
import { DEFAULT_AI_REVIEW_STATUS_CONTEXT, evaluateAiReviewStatus } from "./index.ts";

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
