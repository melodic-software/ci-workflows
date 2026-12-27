import assert from "node:assert/strict";
import { test } from "node:test";

import { BudgetStop, GitHub, Unavailable } from "./github.ts";
import { Incomplete } from "./safety.ts";
import { apply } from "./triage.ts";

const limits = { requests: 5, floor: 20, pages: 2 };
const path = "/orgs/company/dependabot/alerts";
const link = `<https://api.github.com${path}?after=cursor>; rel="next"`;
const headers = { "x-ratelimit-remaining": "80" };
const quota = (remaining: number) =>
  Response.json({}, { headers: { "x-ratelimit-remaining": String(remaining) } });

test("pagination follows opaque cursors, rejects off-origin links and never returns truncated data", async () => {
  const urls: string[] = [];
  const github = new GitHub("read", limits, async (url) => {
    urls.push(String(url));
    return urls.length === 1
      ? Response.json([1], {
          headers: { ...headers, link: link.replace("orgs/company", "organizations/123") },
        })
      : Response.json([2], { headers });
  });
  assert.deepEqual(await github.pages(path), [1, 2]);
  assert.equal(urls[1], `https://api.github.com${path}?per_page=100&after=cursor`);
  for (const next of [
    link,
    link.replace("api.github.com", "example.org"),
    link.replace("/alerts", "/other"),
  ]) {
    const client = new GitHub("read", limits, async () =>
      Response.json([], { headers: { link: next } }),
    );
    await assert.rejects(client.pages(path), Incomplete);
    assert.equal(client.used, next === link ? 2 : 1);
  }
});
test("HTTP denials degrade independently but rate signals stop globally", async () => {
  for (const status of [403, 404, 429]) {
    const github = new GitHub(
      "read",
      limits,
      async () => new Response("untrusted", { status, headers }),
    );
    await assert.rejects(github.pages(path), status === 429 ? BudgetStop : Unavailable);
  }
  const secondary = new GitHub("read", limits, async () =>
    Response.json({ message: "secondary rate limit" }, { status: 403, headers }),
  );
  await assert.rejects(secondary.pages(path), BudgetStop);
});
test("reserve the entire close and honor both run and remaining quota limits", async () => {
  for (const [used, remaining] of [
    [0, 21],
    [0, 20],
    [3, 80],
  ] as const) {
    const github = new GitHub("write", limits, async () => quota(remaining), used);
    await assert.rejects(
      apply(
        github,
        [{ source: "dependabot", repo: "company/demo", action: "close", number: 12, index: 1 }],
        () => {},
      ),
      BudgetStop,
    );
    assert.equal(github.used, used + 1);
  }
});
test("a response reaching the floor prevents any further issue mutation", async () => {
  const github = new GitHub("write", limits, async () => quota(github.used === 1 ? 32 : 20));
  await github.get("/rate_limit");
  await github.write("POST", "/issues", {});
  await assert.rejects(github.write("POST", "/issues", {}), BudgetStop);
  assert.equal(github.used, 2);
});
test("downloads reject untrusted hosts and enforce the byte cap without forwarding credentials", async () => {
  for (const location of [
    "https://uploads.blob.core.windows.net/report",
    "https://blob.core.windows.net.example.org",
    "http://uploads.blob.core.windows.net/report",
  ]) {
    let requests = 0;
    const github = new GitHub("read", limits, async (_, init) => {
      requests++;
      if (requests === 1) return new Response(null, { status: 302, headers: { location } });
      assert.equal(init?.headers, undefined);
      return new Response("too large");
    });
    await assert.rejects(github.download("/artifact/zip", 2), Incomplete);
    assert.equal(requests, location.startsWith("https://uploads.") ? 2 : 1);
  }
});
