import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
} from "../../shared/github-bots.ts";
import {
  CODEX_CODE_REQUEST_MARKER_PREFIX,
  CODEX_SECURITY_REQUEST_MARKER_PREFIX,
  DEFAULT_INITIAL_OPEN_GRACE_MS,
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_ACK_GRACE_MS,
  evaluateCodexFallbackWaitStep,
} from "./index.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/**
 * Build a trusted Codex App issue comment carrying `codex-review-state:v1`.
 * @param {Record<string, unknown>} state
 * @param {Record<string, unknown>} [overrides]
 */
function codexStateComment(state, overrides = {}) {
  return {
    id: 1001,
    user: {
      id: CODEX_BOT_USER_ID,
      login: CODEX_BOT_USER_LOGIN,
      type: "Bot",
    },
    body: `Codex summary\n\n<!-- codex-review-state:v1 ${JSON.stringify(state)} -->`,
    created_at: "2026-12-06T00:00:00Z",
    updated_at: "2026-12-06T00:00:00Z",
    ...overrides,
  };
}

/**
 * Build a workflow request comment carrying a marker.
 * @param {string} body
 */
function requestComment(body) {
  return {
    id: 2001,
    user: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
    body,
    created_at: "2026-12-06T00:00:10Z",
    updated_at: "2026-12-06T00:00:10Z",
  };
}

test("exports expected default timing and marker prefix constants", () => {
  assert.equal(
    CODEX_CODE_REQUEST_MARKER_PREFIX,
    "<!-- factory-codex-code-request:",
  );
  assert.equal(
    CODEX_SECURITY_REQUEST_MARKER_PREFIX,
    "<!-- factory-codex-security-request:",
  );
  assert.equal(DEFAULT_POLL_INTERVAL_MS, 15_000);
  assert.equal(DEFAULT_MAX_WAIT_MS, 240_000);
  assert.equal(DEFAULT_INITIAL_OPEN_GRACE_MS, 20_000);
  assert.equal(DEFAULT_REQUEST_ACK_GRACE_MS, 45_000);
});

test("returns done immediately when neither code nor security fallback is needed", () => {
  const decision = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: [],
    needCodeReview: false,
    needSecurityReview: false,
    elapsedMs: 0,
    requestPostedAtMs: null,
  });
  assert.deepEqual(decision, {
    action: "done",
    reason: "no-codex-fallback-needed",
  });
});

test("fails closed immediately on invalid headSha", () => {
  const decision = evaluateCodexFallbackWaitStep({
    headSha: "not-a-sha",
    comments: [],
    needCodeReview: true,
    needSecurityReview: true,
    elapsedMs: 0,
    requestPostedAtMs: null,
  });
  assert.deepEqual(decision, {
    action: "done",
    reason: "invalid-head-sha",
  });
});

test("returns done when every needed stage is already completed at exact headSha", () => {
  const comments = [
    codexStateComment({
      code_review: {
        commit_sha: SHA_A,
        has_any_findings: false,
        has_unresolved_findings: false,
        status: "completed",
      },
      security_review: {
        commit_sha: SHA_A,
        has_any_findings: true,
        has_unresolved_findings: true,
        status: "completed",
      },
    }),
  ];
  const both = evaluateCodexFallbackWaitStep({
    headSha: SHA_A.toUpperCase(),
    comments,
    needCodeReview: true,
    needSecurityReview: true,
    elapsedMs: 0,
    requestPostedAtMs: null,
  });
  assert.deepEqual(both, {
    action: "done",
    reason: "codex-stages-completed",
  });

  const codeOnly = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: [
      codexStateComment({
        code_review: {
          commit_sha: SHA_A,
          has_any_findings: false,
          has_unresolved_findings: false,
          status: "completed",
        },
        security_review: null,
      }),
    ],
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: 5_000,
    requestPostedAtMs: null,
  });
  assert.deepEqual(codeOnly, {
    action: "done",
    reason: "codex-stages-completed",
  });
});

test("ignores untrusted authors and stale commit_sha reviews", () => {
  const spoofedAndStale = [
    codexStateComment(
      {
        code_review: {
          commit_sha: SHA_A,
          has_any_findings: false,
          has_unresolved_findings: false,
          status: "completed",
        },
        security_review: null,
      },
      { user: { id: 999, login: "spoofed-user", type: "User" } },
    ),
    codexStateComment({
      code_review: {
        commit_sha: SHA_B,
        has_any_findings: false,
        has_unresolved_findings: false,
        status: "completed",
      },
      security_review: null,
    }),
  ];
  const decision = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: spoofedAndStale,
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: 0,
    requestPostedAtMs: null,
  });
  assert.deepEqual(decision, {
    action: "wait",
    delayMs: DEFAULT_POLL_INTERVAL_MS,
    reason: "awaiting-codex-review",
  });
});

test("waits during initialOpenGraceMs before requesting code review, then requests once after grace", () => {
  const duringGrace = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: [],
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: DEFAULT_INITIAL_OPEN_GRACE_MS - 1,
    requestPostedAtMs: null,
  });
  assert.deepEqual(duringGrace, {
    action: "wait",
    delayMs: DEFAULT_POLL_INTERVAL_MS,
    reason: "awaiting-codex-review",
  });

  const afterGrace = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: [],
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: DEFAULT_INITIAL_OPEN_GRACE_MS,
    requestPostedAtMs: null,
  });
  assert.deepEqual(afterGrace, {
    action: "request",
    stages: ["code-review"],
    commentBody: `@codex review\n${CODEX_CODE_REQUEST_MARKER_PREFIX}${SHA_A} -->`,
    reason: "request-codex-code-review",
  });
});

test("requests security review immediately in parallel even while code_review is running", () => {
  const comments = [
    codexStateComment({
      code_review: {
        commit_sha: SHA_A,
        has_any_findings: null,
        has_unresolved_findings: null,
        status: "running",
      },
      security_review: null,
    }),
  ];
  const requestSec = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments,
    needCodeReview: true,
    needSecurityReview: true,
    elapsedMs: 0,
    requestPostedAtMs: null,
  });
  assert.deepEqual(requestSec, {
    action: "request",
    stages: ["security-review"],
    commentBody: `@codex security review\n${CODEX_SECURITY_REQUEST_MARKER_PREFIX}${SHA_A} -->`,
    reason: "request-codex-security-review",
  });

  const afterSecRequested = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: [
      ...comments,
      requestComment(
        `@codex security review\n${CODEX_SECURITY_REQUEST_MARKER_PREFIX}${SHA_A} -->`,
      ),
    ],
    needCodeReview: true,
    needSecurityReview: true,
    elapsedMs: 5_000,
    requestPostedAtMs: 0,
  });
  assert.deepEqual(afterSecRequested, {
    action: "wait",
    delayMs: DEFAULT_POLL_INTERVAL_MS,
    reason: "awaiting-codex-review",
  });
});

test("idempotent markers prevent duplicate code and security requests", () => {
  const comments = [
    requestComment(
      `@codex security review\n${CODEX_SECURITY_REQUEST_MARKER_PREFIX}${SHA_A} -->`,
    ),
    requestComment(
      `@codex review\n${CODEX_CODE_REQUEST_MARKER_PREFIX}${SHA_A} -->`,
    ),
  ];
  const decision = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments,
    needCodeReview: true,
    needSecurityReview: true,
    elapsedMs: 30_000,
    requestPostedAtMs: 20_000,
  });
  assert.deepEqual(decision, {
    action: "wait",
    delayMs: DEFAULT_POLL_INTERVAL_MS,
    reason: "awaiting-codex-review",
  });
});

test("waits while needed stage is running beyond requestAckGraceMs and finishes once completed", () => {
  const codeRequest = requestComment(
    `@codex review\n${CODEX_CODE_REQUEST_MARKER_PREFIX}${SHA_A} -->`,
  );
  const runningComments = [
    codeRequest,
    codexStateComment({
      code_review: {
        commit_sha: SHA_A,
        has_any_findings: null,
        has_unresolved_findings: null,
        status: "running",
      },
      security_review: null,
    }),
  ];
  const stillRunning = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: runningComments,
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: 120_000,
    requestPostedAtMs: 20_000,
  });
  assert.deepEqual(stillRunning, {
    action: "wait",
    delayMs: DEFAULT_POLL_INTERVAL_MS,
    reason: "awaiting-codex-review",
  });

  const completed = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: [
      codeRequest,
      codexStateComment({
        code_review: {
          commit_sha: SHA_A,
          has_any_findings: false,
          has_unresolved_findings: false,
          status: "completed",
        },
        security_review: null,
      }),
    ],
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: 135_000,
    requestPostedAtMs: 20_000,
  });
  assert.deepEqual(completed, {
    action: "done",
    reason: "codex-stages-completed",
  });
});

test("exits early when all missing stages were requested and remain unacknowledged past requestAckGraceMs", () => {
  const comments = [
    requestComment(
      `@codex review\n${CODEX_CODE_REQUEST_MARKER_PREFIX}${SHA_A} -->`,
    ),
  ];
  const justBeforeGrace = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments,
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: 20_000 + DEFAULT_REQUEST_ACK_GRACE_MS - 1,
    requestPostedAtMs: 20_000,
  });
  assert.deepEqual(justBeforeGrace, {
    action: "wait",
    delayMs: DEFAULT_POLL_INTERVAL_MS,
    reason: "awaiting-codex-review",
  });

  const atGrace = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments,
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: 20_000 + DEFAULT_REQUEST_ACK_GRACE_MS,
    requestPostedAtMs: 20_000,
  });
  assert.deepEqual(atGrace, {
    action: "done",
    reason: "codex-request-unacknowledged",
  });

  const preExistingMarkerNoPostedAt = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments,
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: DEFAULT_REQUEST_ACK_GRACE_MS,
    requestPostedAtMs: null,
  });
  assert.deepEqual(preExistingMarkerNoPostedAt, {
    action: "done",
    reason: "codex-request-unacknowledged",
  });
});

test("caps delayMs to remaining maxWaitMs and returns max-wait-exceeded at budget", () => {
  const runningComments = [
    codexStateComment({
      code_review: {
        commit_sha: SHA_A,
        has_any_findings: null,
        has_unresolved_findings: null,
        status: "running",
      },
      security_review: null,
    }),
  ];
  const nearCap = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: runningComments,
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: DEFAULT_MAX_WAIT_MS - 4_000,
    requestPostedAtMs: null,
  });
  assert.deepEqual(nearCap, {
    action: "wait",
    delayMs: 4_000,
    reason: "awaiting-codex-review",
  });

  const atCap = evaluateCodexFallbackWaitStep({
    headSha: SHA_A,
    comments: runningComments,
    needCodeReview: true,
    needSecurityReview: false,
    elapsedMs: DEFAULT_MAX_WAIT_MS,
    requestPostedAtMs: null,
  });
  assert.deepEqual(atCap, {
    action: "done",
    reason: "max-wait-exceeded",
  });
});
