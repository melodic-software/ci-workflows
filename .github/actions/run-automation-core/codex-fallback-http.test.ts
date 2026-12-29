import assert from "node:assert/strict";
import test from "node:test";

import { fetchPullRequestList } from "./commands/codex-fallback-http.ts";

const read = (answer: (url: string) => Response) =>
  fetchPullRequestList(
    {
      fetchImpl: async (url) => answer(String(url)),
      apiBaseUrl: "https://api.example.com",
      owner: "octo",
      repo: "repo",
      prNumber: 1,
      token: "unused",
    },
    "items",
  );

const page = (items: unknown, next?: string) =>
  Response.json(items, next ? { headers: { link: `<${next}>; rel="next"` } } : {});

test("a list is read page by page, and entries that are not objects become empty ones", async () => {
  const second = "https://api.example.com/second";
  const list = await read((url) =>
    url === second ? page([{ id: 2 }]) : page([{ id: 1 }, null], second),
  );
  assert.deepEqual(list, { ok: true, items: [{ id: 1 }, {}, { id: 2 }], complete: true });
});

test("a next page on another host or without an end leaves the list incomplete", async () => {
  const other = await read(() => page([{}], "https://other.example.com/next"));
  assert.deepEqual(other, { ok: true, items: [{}], complete: false });
  const endless = await read((url) => page([{}], url));
  assert.deepEqual([endless.ok, endless.ok && endless.complete], [true, false]);
  assert.equal(endless.ok && endless.items.length, 50);
});

test("a refused, malformed or failed answer is reported", async () => {
  const failure = { ok: false, status: 200 };
  assert.deepEqual(await read(() => new Response("", { status: 403 })), {
    ...failure,
    status: 403,
    error: "HTTP 403",
  });
  assert.deepEqual(await read(() => page({})), {
    ...failure,
    error: "items response was not an array",
  });
  for (const thrown of [new Error("offline"), "offline"]) {
    const answer = () => {
      throw thrown;
    };
    assert.deepEqual(await read(answer), { ok: false, status: 0, error: "offline" });
  }
});
