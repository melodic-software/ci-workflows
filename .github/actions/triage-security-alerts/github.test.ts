import assert from "node:assert/strict";
import { test } from "node:test";

import { BudgetStop, GitHub, RequestError, Unavailable } from "./github.ts";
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
        [
          {
            source: "dependabot",
            repo: "company/demo",
            action: "close",
            number: 12,
            private: false,
          },
        ],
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

test("transient GETs retry once against both budget limits and never retry a rate signal", async () => {
  for (const status of [500, 502, 503, 504]) {
    const client = new GitHub("read", limits, async () =>
      client.used === 1
        ? new Response("unsafe", { status, headers })
        : Response.json([1], { headers }),
    );
    assert.deepEqual(await client.pages(path), [1]);
    assert.equal(client.used, 2);
  }
  for (const [requests, extra] of [
    [1, {}],
    [3, { "retry-after": "1" }],
    [3, { "x-ratelimit-remaining": "20" }],
  ] as const) {
    const github = new GitHub(
      "read",
      { ...limits, requests },
      async () => new Response("", { status: 503, headers: { ...headers, ...extra } }),
    );
    await assert.rejects(github.get(path), BudgetStop);
    assert.equal(github.used, 1);
  }
});

test("permanent GET failures and writes return redacted typed errors without extra attempts", async () => {
  for (const status of [410, 422, 503]) {
    const github = new GitHub(
      "read",
      limits,
      async () => new Response("unsafe", { status, headers }),
    );
    await assert.rejects(
      github.get(path),
      (error) => error instanceof RequestError && error.message === `http-${status}`,
    );
    assert.equal(github.used, status === 503 ? 2 : 1);
    github.remaining = 90;
    const before = github.used;
    await assert.rejects(
      github.write("PATCH", path, {}),
      (error) => error instanceof RequestError && error.message === `http-${status}`,
    );
    assert.equal(github.used, before + 1);
  }
});

test("artifact redirects are single-hop, credential-free and limited even when the server lies", async () => {
  const location = "https://results.actions.githubusercontent.com/report";
  for (const target of [
    location,
    "https://user@files.githubusercontent.com/x",
    "https://files.githubusercontent.com:8080/x",
    "invalid",
  ]) {
    const calls: (RequestInit | undefined)[] = [];
    const client = new GitHub("read", limits, async (_, init) => {
      calls.push(init);
      if (calls.length === 1)
        return new Response(null, { status: 302, headers: { location: target } });
      if (calls.length === 2) return new Response(null, { status: 502 });
      return new Response("larger", { headers: { "content-length": "1" } });
    });
    await assert.rejects(client.download("/artifact/zip", 4), {
      message: target === location ? "artifact-size" : "artifact-location",
    });
    assert.equal(calls.length, target === location ? 3 : 1);
    assert.equal(calls[0]?.redirect, "manual");
    for (const options of calls.slice(1)) {
      assert.equal(options?.redirect, "error");
      assert.equal(options?.headers, undefined);
    }
  }
});

test("network failures and malformed response bytes never include raw detail in errors", async () => {
  const network = new GitHub("read", limits, async () => {
    throw new TypeError("unsafe");
  });
  await assert.rejects(network.get(path), { message: "network-failure" });
  const malformed = new GitHub("read", limits, async () => new Response("unsafe"));
  await assert.rejects(malformed.get(path), { message: "invalid-json" });
});

test("a broken response stream cannot hide a 5xx, block retry, or stop later writes", async () => {
  const broken = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("unsafe"));
        },
      }),
      { status: 502, headers },
    );
  const reader = new GitHub("read", limits, async () =>
    reader.used === 1 ? broken() : Response.json([1], { headers }),
  );
  assert.deepEqual(await reader.get(path), [1]);

  const writer = new GitHub("write", limits, async () =>
    writer.used === 2 ? broken() : quota(80),
  );
  const change = {
    action: "create",
    source: "codeql",
    repo: "company/demo",
    private: false,
    title: "CodeQL",
    body: "issue",
  } as const;
  const reports: unknown[] = [];
  await apply(writer, [change, { ...change, repo: "company/next" }], (...args) =>
    reports.push(args),
  );
  assert.equal(writer.used, 3);
  assert.deepEqual(reports, [["failed"], ["create"]]);
});
