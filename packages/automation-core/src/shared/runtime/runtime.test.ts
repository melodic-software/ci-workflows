import assert from "node:assert/strict";
import test from "node:test";

import {
  abortableSleep,
  BYTES_PER_KB,
  calculateBackoffMs,
  extractHeaderDelayMs,
  kbToBytes,
  matchOutOfScopeProposal,
  paginateGraphqlConnection,
  paginateRestList,
  parseNextLink,
  parseRateLimitResetMs,
  parseRetryAfterMs,
  parseScopeKnowledgeBase,
  sha256Hex,
  sha256ShortHex,
  truncateUtf8ToBytes,
  utf8ByteLength,
  withBoundedRetry,
  withBoundedRetryDetailed,
} from "./index.ts";

test("sha256 helpers produce stable hex digests and bounded prefixes", () => {
  const full = sha256Hex("hello world");
  assert.equal(full, "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
  assert.equal(sha256ShortHex("hello world"), "b94d27b9");
  assert.equal(sha256ShortHex("hello world", 2), "b94d");
  assert.equal(sha256ShortHex(new Uint8Array([1, 2, 3]), 12).length, 12);
});

test("utf8 helpers preserve Unicode scalar boundaries when truncating", () => {
  assert.equal(BYTES_PER_KB, 1024);
  assert.equal(kbToBytes(2), 2048);
  assert.equal(kbToBytes(-5), 0);

  const emojis = "ab🚀🔥cd";
  assert.equal(utf8ByteLength(emojis), 12);
  const truncated = truncateUtf8ToBytes(emojis, 9, "..");
  assert.ok(utf8ByteLength(truncated) <= 9);
  assert.equal(truncated, "ab🚀..");
  assert.equal(Buffer.from(truncated, "utf8").toString("utf8"), truncated);
});

test("scope filter matches path globs and multi-keyword exclusions", () => {
  const kb = parseScopeKnowledgeBase(`# Deferred Scope
## Legacy Shim Directory
Keywords: legacy, shim, deprecated
Keep \`packages/legacy-shim/**\` frozen.

## Telemetry Backlog
Keywords: cardinality, histograms
High-cardinality histogram buckets are intentionally deferred.
`);

  assert.equal(kb.rules.length, 2);
  const byPath = matchOutOfScopeProposal(
    {
      title: "Refactor legacy parser",
      paths: ["packages/legacy-shim/src/index.mjs"],
    },
    kb,
  );
  assert.equal(byPath.matched, true);
  assert.equal(byPath.confidence, "path");

  const byKeyword = matchOutOfScopeProposal("Add high cardinality histograms per PR file", kb);
  assert.equal(byKeyword.matched, true);
  assert.equal(byKeyword.confidence, "keyword");

  const unrelated = matchOutOfScopeProposal("Fix typo in README", kb);
  assert.equal(unrelated.matched, false);
});

test("retry helpers honor Retry-After, x-ratelimit-reset, jitter, monotonic timing, and AbortSignal", async () => {
  const now = 1_700_000_000_000;
  assert.equal(parseRetryAfterMs({ "Retry-After": "3.2" }, now), 3200);
  const futureDate = new Date(now + 5000).toUTCString();
  assert.equal(parseRetryAfterMs({ "retry-after": futureDate }, now), 5000);

  const resetEpoch = String(Math.floor(now / 1000) + 10);
  assert.equal(parseRateLimitResetMs({ "x-ratelimit-reset": resetEpoch }, now), 11_000);
  assert.equal(
    extractHeaderDelayMs(
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetEpoch },
      5000,
      now,
    ),
    5000,
  );

  const backoffZero = calculateBackoffMs(2, {
    baseDelayMs: 100,
    maxDelayMs: 1000,
    jitterRatio: 0.5,
    random: () => 0,
  });
  assert.equal(backoffZero, 100);

  let fakeNs = 10_000_000n;
  let attempts = 0;
  const delays: number[] = [];
  const outcome = await withBoundedRetryDetailed(
    async () => {
      attempts += 1;
      fakeNs += 5_000_000n;
      if (attempts < 3) {
        const transient = Object.assign(new Error("Rate limited"), {
          status: 429,
          headers: { "retry-after": "1" },
        });
        throw transient;
      }
      return "ok";
    },
    {
      maxAttempts: 4,
      monotonicNs: () => fakeNs,
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );
  assert.equal(outcome.value, "ok");
  assert.equal(outcome.attempts, 3);
  assert.equal(outcome.elapsedMs, 15);
  assert.deepEqual(delays, [1000, 1000]);

  const controller = new AbortController();
  const sleepPromise = abortableSleep(5000, controller.signal);
  controller.abort(new Error("user cancelled"));
  await assert.rejects(sleepPromise, /user cancelled/);

  await assert.rejects(
    withBoundedRetry(async () => "never", { signal: controller.signal }),
    /user cancelled/,
  );
});

test("pagination prevents silent truncation and detects cursor loops", async () => {
  const full = await paginateGraphqlConnection(async (after) => {
    if (after === null) {
      return {
        nodes: [1, 2],
        pageInfo: { hasNextPage: true, endCursor: "c1" },
        totalCount: 3,
      };
    }
    return {
      nodes: [3],
      pageInfo: { hasNextPage: false, endCursor: "c2" },
      totalCount: 3,
    };
  });
  assert.equal(full.truncated, false);
  assert.equal(full.stopReason, "completed");
  assert.deepEqual(full.items, [1, 2, 3]);
  assert.equal(full.totalCount, 3);

  const looped = await paginateGraphqlConnection(async () => ({
    nodes: ["a"],
    pageInfo: { hasNextPage: true, endCursor: "same-cursor" },
  }));
  assert.equal(looped.truncated, true);
  assert.equal(looped.stopReason, "cursor-loop-detected");

  const capped = await paginateGraphqlConnection(
    async (_after, idx) => ({
      nodes: [idx],
      pageInfo: { hasNextPage: true, endCursor: `c${idx}` },
    }),
    { maxPages: 2 },
  );
  assert.equal(capped.truncated, true);
  assert.equal(capped.stopReason, "max-pages-reached");
  assert.deepEqual(capped.items, [0, 1]);

  assert.equal(
    parseNextLink(
      '<https://api.github.com/items?page=2>; rel="next", <https://api.github.com/items?page=5>; rel="last"',
    ),
    "https://api.github.com/items?page=2",
  );

  const restResult = await paginateRestList(async ({ page }) => {
    if (page === 1) {
      return {
        items: ["x"],
        linkHeader: '<https://api.github.com/items?page=2>; rel="next"',
      };
    }
    return { items: ["y"], linkHeader: null };
  });
  assert.equal(restResult.truncated, false);
  assert.deepEqual(restResult.items, ["x", "y"]);
});
