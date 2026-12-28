import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  appendJsonlRecord,
  elideCiLog,
  isTransientNetworkError,
  paginateGraphqlConnection,
  paginateRestList,
  readJsonlRecords,
  stripAnsiEscapes,
  truncateUtf8ToBytes,
  utf8ByteLength,
  withBoundedRetry,
  writeStepSummary,
} from "./index.ts";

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
  const link = (page: number) => `<https://api.github.com/items?page=${page}>; rel="next"`;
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

  assert.deepEqual({ ...timestamped, originalBytes: 0 }, { ...plain, originalBytes: 0 });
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
  assert.equal(isTransientNetworkError(withCause({}, { code: "ERR_INVALID_URL" })), false);
});
