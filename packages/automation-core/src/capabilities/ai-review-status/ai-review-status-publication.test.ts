import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  createRecordingPublisher,
  PASSING_STAGES,
  SHA_A,
  SHA_B,
  SHA_MG,
} from "./ai-review-status.fixture.ts";
import {
  AUTOMATION_OFF_PROVENANCE,
  boundDescription,
  DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH,
  DEGRADED_DETERMINISTIC_PROVENANCE,
  evaluateAiReviewStatus,
  publishAiReviewStatus,
} from "./index.ts";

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
});
