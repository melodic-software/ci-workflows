import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  abortableSleep,
  appendJsonlRecord,
  BYTES_PER_KB,
  calculateBackoffMs,
  elideCiLog,
  extractHeaderDelayMs,
  isTransientNetworkError,
  kbToBytes,
  matchOutOfScopeProposal,
  paginateGraphqlConnection,
  paginateRestList,
  parseNextLink,
  parseRateLimitResetMs,
  parseRetryAfterMs,
  parseScopeKnowledgeBase,
  readJsonlRecords,
  sha256Hex,
  sha256ShortHex,
  stripAnsiEscapes,
  truncateUtf8ToBytes,
  utf8ByteLength,
  withBoundedRetry,
  withBoundedRetryDetailed,
  writeStepSummary,
} from "./index.ts";

test("sha256 helpers produce stable hex digests and bounded prefixes", () => {
  const full = sha256Hex("hello world");
  assert.equal(
    full,
    "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
  );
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

  const byKeyword = matchOutOfScopeProposal(
    "Add high cardinality histograms per PR file",
    kb,
  );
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
  assert.equal(
    parseRateLimitResetMs({ "x-ratelimit-reset": resetEpoch }, now),
    11_000,
  );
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

test("log elision strips ANSI, timestamps, boilerplate, duplicates, and keeps error windows", () => {
  const raw = [
    "2026-12-13T18:00:01.1234567Z ##[group]Set up job",
    "2026-12-13T18:00:01.2234567Z Current runner version: 2.321.0",
    "2026-12-13T18:00:01.3234567Z \u001b[32mPreparing all required actions\u001b[0m",
    "2026-12-13T18:00:01.4234567Z ##[endgroup]",
    "2026-12-13T18:00:02.0000000Z running noisy step",
    "2026-12-13T18:00:02.1000000Z running noisy step",
    "2026-12-13T18:00:02.2000000Z running noisy step",
    "2026-12-13T18:00:03.0000000Z unrelated setup info before failure",
    "2026-12-13T18:00:04.0000000Z \u001b[31mTypeError: expected config to include stage\u001b[0m",
    "2026-12-13T18:00:04.1000000Z     at checkConfig (src/config.ts:42:9)",
    "2026-12-13T18:00:04.2000000Z     at main (src/cli.ts:10:5)",
    "2026-12-13T18:00:05.0000000Z token leaked ghp_abcdefghijklmnopqrstuvwxyz123456",
  ].join("\n");

  assert.equal(stripAnsiEscapes("\u001b[31mred\u001b[0m"), "red");
  const result = elideCiLog(raw, { maxBytes: 2048, tailLines: 2 });
  assert.equal(result.truncated, false);
  assert.equal(result.removedBoilerplateLines, 4);
  assert.equal(result.collapsedDuplicateLines, 2);
  assert.equal(result.errorAnchorCount, 1);
  assert.match(result.text, /\[repeated 2 more times\]/);
  assert.match(result.text, /TypeError: expected config to include stage/);
  assert.match(result.text, /at main \(src\/cli\.ts:10:5\)/);
  assert.match(result.text, /\[REDACTED\]/);
  assert.doesNotMatch(result.text, /2026-12-13T/);
});

test("runtime IO helpers write step summary and round-trip jsonl records", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "automation-runtime-"));
  try {
    const summaryPath = join(tempRoot, "summary.md");
    const skipped = await writeStepSummary("ignored", "");
    assert.equal(skipped.written, false);

    const written = await writeStepSummary("## Passed", summaryPath);
    assert.equal(written.written, true);
    assert.equal(await readFile(summaryPath, "utf8"), "## Passed\n");

    const jsonlPath = join(tempRoot, "events.jsonl");
    assert.deepEqual(await readJsonlRecords(jsonlPath), []);
    await appendJsonlRecord(jsonlPath, { id: 1, ok: true });
    await appendJsonlRecord(jsonlPath, { id: 2, ok: false });
    assert.deepEqual(await readJsonlRecords(jsonlPath), [
      { id: 1, ok: true },
      { id: 2, ok: false },
    ]);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("REST pagination reports item caps, repeated links, and page caps", async () => {
  const link = (page: number) =>
    `<https://api.github.com/items?page=${page}>; rel="next"`;
  const requests: unknown[] = [];

  const maxItems = await paginateRestList(
    async ({ page }) => ({ items: [page, page * 10], linkHeader: link(page) }),
    { maxItems: 3 },
  );
  assert.deepEqual(maxItems, {
    items: [1, 10, 2],
    pagesFetched: 2,
    truncated: true,
    stopReason: "max-items-reached",
    lastCursor: "https://api.github.com/items?page=1",
  });

  const looped = await paginateRestList(async () => ({
    items: ["a"],
    linkHeader: link(9),
  }));
  assert.deepEqual(looped, {
    items: ["a", "a"],
    pagesFetched: 2,
    truncated: true,
    stopReason: "cursor-loop-detected",
    lastCursor: "https://api.github.com/items?page=9",
  });

  const maxPages = await paginateRestList(
    async (request) => {
      requests.push(request);
      return { items: [request.page], linkHeader: link(request.page + 1) };
    },
    { maxPages: 2 },
  );
  assert.deepEqual(maxPages, {
    items: [1, 2],
    pagesFetched: 2,
    truncated: true,
    stopReason: "max-pages-reached",
    lastCursor: "https://api.github.com/items?page=3",
  });
  assert.deepEqual(requests, [
    { nextUrl: null, page: 1 },
    { nextUrl: "https://api.github.com/items?page=2", page: 2 },
  ]);
});

test("GraphQL pagination reports a missing cursor", async () => {
  const result = await paginateGraphqlConnection(async () => ({
    nodes: ["a"],
    pageInfo: { hasNextPage: true, endCursor: null },
  }));
  assert.deepEqual(result, {
    items: ["a"],
    pagesFetched: 1,
    truncated: true,
    stopReason: "missing-cursor",
  });
});

test("utf8 helpers count and cut multi-byte characters and lone surrogates", () => {
  assert.equal(utf8ByteLength(""), 0);
  assert.equal(utf8ByteLength("a\u00e9\u20ac\u{1f680}"), 10);
  assert.equal(utf8ByteLength("\ud800x\udc00"), 7);
  assert.equal(truncateUtf8ToBytes("\u20ac\u20ac\u20ac", 5, ""), "\u20ac");
  assert.equal(truncateUtf8ToBytes("a\u{1f680}b", 4, ""), "a");
  assert.equal(truncateUtf8ToBytes("a\u{1f680}b", 5, ""), "a\u{1f680}");
  assert.equal(truncateUtf8ToBytes("\ud800xyz", 4, ""), "\ud800x");
  assert.equal(truncateUtf8ToBytes("\ud800xyz", 2, ""), "");
  assert.equal(truncateUtf8ToBytes("abcdef", 2), "..");
});

test("log elision keeps the same lines with and without runner timestamps", () => {
  const lines = [
    "##[group]Run tests",
    "setup",
    "  npm warn deprecated package",
    "",
    "  FAIL src/config.test.ts",
    "TypeError: expected config to include stage",
    ...Array.from({ length: 30 }, (_, i) => `    at frame${i} (a.ts:${i}:1)`),
    ...Array.from({ length: 40 }, (_, i) => `filler ${i}`),
  ];
  const stamped = lines.map((line) => `2026-12-13T18:00:04.1000000Z ${line}`);
  const plain = elideCiLog(lines.join("\n"), { tailLines: 1 });
  const timestamped = elideCiLog(stamped.join("\n"), { tailLines: 1 });

  assert.deepEqual(
    { ...timestamped, originalBytes: 0 },
    { ...plain, originalBytes: 0 },
  );
  assert.equal(timestamped.errorAnchorCount, 2);
  assert.equal(timestamped.removedBoilerplateLines, 2);
  assert.match(timestamped.text, /^ {4}at frame29 \(a\.ts:29:1\)$/m);
  assert.match(timestamped.text, /\[39 log lines elided\]/);
});

test("pagination reports items that maxItems drops from the last page", async () => {
  const cut = { truncated: true, stopReason: "max-items-reached" };
  const whole = { truncated: false, stopReason: "completed" };

  const rest = (maxItems: number) =>
    paginateRestList(async () => ({ items: [1, 2, 3] }), { maxItems });
  assert.deepEqual(await rest(2), { items: [1, 2], pagesFetched: 1, ...cut });
  assert.deepEqual(await rest(3), {
    items: [1, 2, 3],
    pagesFetched: 1,
    ...whole,
  });

  const graphql = (maxItems: number) =>
    paginateGraphqlConnection(
      async (after) => ({
        nodes: [1, 2],
        pageInfo: { hasNextPage: after === null, endCursor: "c1" },
      }),
      { maxItems },
    );
  assert.deepEqual(await graphql(3), {
    items: [1, 2, 1],
    pagesFetched: 2,
    lastCursor: "c1",
    ...cut,
  });
  assert.deepEqual(await graphql(4), {
    items: [1, 2, 1, 2],
    pagesFetched: 2,
    lastCursor: "c1",
    ...whole,
  });
});

test("the default retry policy retries a fetch whose connection was closed", async () => {
  const server = createServer((socket) => socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    let attempts = 0;
    await assert.rejects(
      withBoundedRetry(
        async () => {
          attempts += 1;
          return fetch(`http://127.0.0.1:${port}/`);
        },
        { maxAttempts: 3, sleep: async () => {} },
      ),
      TypeError,
    );
    assert.equal(attempts, 3);
  } finally {
    server.close();
  }
});

test("a transient cause counts only when the error has no HTTP status", () => {
  const cause = Object.assign(new Error("reset"), { code: "ECONNRESET" });
  const withCause = (own: object, inner: unknown = cause) =>
    Object.assign(new Error("failed", { cause: inner }), own);

  assert.equal(isTransientNetworkError(withCause({})), true);
  assert.equal(isTransientNetworkError(withCause({ status: 503 })), true);
  assert.equal(isTransientNetworkError(withCause({ status: 404 })), false);
  assert.equal(isTransientNetworkError(withCause({}, "ECONNRESET")), false);
  assert.equal(
    isTransientNetworkError(withCause({}, { code: "ERR_INVALID_URL" })),
    false,
  );
});
