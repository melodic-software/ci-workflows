import assert from "node:assert/strict";
import { test } from "node:test";

import {
  GITHUB_PR_COMMITS_REST_CAP,
  GITHUB_PR_FILES_CAP,
  paginatePullCommits,
  paginatePullFiles,
  parseNextLink,
} from "./github-pagination.mjs";
import { BoundaryParseError, parseGitHubPrSnapshot } from "./github-reader.mjs";
import { err, FAILURE_CLASSES, ok } from "./result.mjs";
import {
  DEFAULT_MAX_RETRIES,
  isRetryableResponse,
  parseRateLimitDelayMs,
  withBoundedRetry,
} from "./retry.mjs";

const SHA_A = "a".repeat(40);
const shaOf = (/** @type {number} */ n) => n.toString(16).padStart(40, "0");

/** @param {Record<string, unknown>} [overrides] */
function basePr(overrides = {}) {
  return {
    number: 101,
    headSha: SHA_A,
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: "",
    checks: [{ name: "CI Status", status: "COMPLETED", conclusion: "SUCCESS" }],
    reviewThreads: [],
    priorCommitRollups: ["SUCCESS"],
    ...overrides,
  };
}

test("result constructors enforce closed FAILURE_CLASSES", () => {
  assert.equal(FAILURE_CLASSES.has("rate-limit"), true);
  assert.deepEqual(ok(42), { ok: true, value: 42 });
  assert.deepEqual(
    err({
      code: /** @type {any} */ ("unknown-code"),
      message: "fallback",
      retryable: false,
    }),
    {
      ok: false,
      error: { code: "other", message: "fallback", retryable: false },
    },
  );
});

test("GitHub reader normalizes empty reviewDecision, isolates owner approval gate, and fails closed", () => {
  const ir = parseGitHubPrSnapshot(
    basePr({
      reviewDecision: "",
      checks: [
        { name: "CI Status", status: "COMPLETED", conclusion: "SUCCESS" },
        { name: "Code Review Gate", status: "IN_PROGRESS", conclusion: null },
      ],
    }),
  );
  assert.equal(ir.reviewDecision, null);
  assert.equal(ir.hadPreviousPassingCi, true);
  assert.equal(ir.ownerGatePending, true);
  assert.equal(ir.checks[1]?.kind, "code-review-gate");

  assert.throws(() => parseGitHubPrSnapshot(null), BoundaryParseError);
  assert.throws(
    () => parseGitHubPrSnapshot(basePr({ headSha: "not-a-sha" })),
    BoundaryParseError,
  );
  assert.throws(
    () => parseGitHubPrSnapshot(basePr({ reviewDecision: "BOGUS" })),
    BoundaryParseError,
  );
  assert.throws(
    () => parseGitHubPrSnapshot(basePr({ checks: undefined })),
    BoundaryParseError,
  );
  assert.throws(
    () => parseGitHubPrSnapshot(basePr({ reviewThreads: null })),
    BoundaryParseError,
  );
  assert.throws(
    () => parseGitHubPrSnapshot(basePr({ isDraft: "false" })),
    BoundaryParseError,
  );
});

test("parseNextLink, paginatePullFiles (3,000 cap), and paginatePullCommits (>250 cursor) work cleanly", async () => {
  assert.equal(parseNextLink(null), null);
  assert.equal(
    parseNextLink(
      '<https://api.github.com/repos/a/b/pulls/1/files?page=2>; rel="next", <https://api.github.com/repos/a/b/pulls/1/files?page=5>; rel="last"',
    ),
    "https://api.github.com/repos/a/b/pulls/1/files?page=2",
  );
  assert.equal(GITHUB_PR_FILES_CAP, 3000);
  assert.equal(GITHUB_PR_COMMITS_REST_CAP, 250);

  const capped = await paginatePullFiles({
    perPage: 100,
    maxFiles: GITHUB_PR_FILES_CAP,
    expectedTotalFiles: 3120,
    fetchPage: async ({ page, perPage }) => ({
      items: Array.from({ length: perPage }, (_, idx) => ({
        filename: `dir/file-${(page - 1) * perPage + idx}.mjs`,
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
      })),
      nextUrl: `https://api.example/files?page=${page + 1}`,
    }),
  });
  assert.equal(capped.totalCount, 3000);
  assert.equal(capped.pagesFetched, 30);
  assert.equal(capped.capReached, true);
  assert.equal(capped.truncated, true);

  const viaCursor = await paginatePullCommits({
    expectedTotalCommits: 310,
    fetchCursorPage: async (afterCursor) => {
      const batch = afterCursor === null ? 0 : Number(afterCursor);
      const count = batch === 3 ? 10 : 100;
      return {
        items: Array.from({ length: count }, (_, idx) => ({
          sha: shaOf(batch * 100 + idx + 1),
          message: `cursor commit ${batch}-${idx}`,
        })),
        hasNextPage: batch < 3,
        endCursor: batch < 3 ? String(batch + 1) : null,
      };
    },
  });
  assert.equal(viaCursor.totalCount, 310);
  assert.equal(viaCursor.pagesFetched, 4);
  assert.equal(viaCursor.usedCursorPagination, true);
  assert.equal(viaCursor.truncated, false);
});

test("withBoundedRetry enforces max_retries=3 keyed to x-ratelimit-reset and retry-after", async () => {
  assert.equal(DEFAULT_MAX_RETRIES, 3);
  assert.equal(isRetryableResponse(429), true);
  assert.equal(
    isRetryableResponse(403, { "x-ratelimit-remaining": "0" }),
    true,
  );
  assert.equal(isRetryableResponse(404), false);

  const nowMs = 1_700_000_000_000;
  const resetPlan = parseRateLimitDelayMs(
    { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000010" },
    { attempt: 1, nowMs, maxDelayMs: 60_000 },
  );
  assert.equal(resetPlan.source, "x-ratelimit-reset");
  assert.equal(resetPlan.delayMs, 11_000);

  /** @type {number[]} */
  const sleeps = [];
  let calls = 0;
  const recovered = await withBoundedRetry(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor((nowMs + 4000) / 1000)),
          },
          message: "primary rate limit",
        };
      }
      if (calls === 2) {
        throw {
          status: 429,
          headers: { "retry-after": "2" },
          message: "secondary rate limit",
        };
      }
      return "ok-value";
    },
    {
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  assert.equal(recovered.ok, true);
  if (recovered.ok) {
    assert.equal(recovered.value.value, "ok-value");
    assert.equal(recovered.value.attempts, 3);
    assert.deepEqual(sleeps, [5000, 2000]);
  }

  let authCalls = 0;
  const authDenied = await withBoundedRetry(
    async () => {
      authCalls += 1;
      throw { status: 401, message: "bad credentials" };
    },
    { sleep: async () => {} },
  );
  assert.equal(authCalls, 1);
  assert.equal(authDenied.ok, false);
});
