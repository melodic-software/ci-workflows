import assert from "node:assert/strict";
import { test } from "node:test";

import {
  alert,
  api,
  fixture,
  headers,
  issue,
  issuePath,
  org,
  repository,
} from "./triage-fixture.ts";

const warnings = (log: string[]) => log.filter((line) => line.startsWith("::warning::"));

test("collection stops fail the job, annotate once and never publish an incomplete plan", async (t) => {
  for (const [input, reason] of [
    [new Response("unsafe", { status: 403, headers }), "http-403"],
    [{ repositories: [] }, "no-targets"],
    [new Response("unsafe", { status: 429, headers }), "rate-limited"],
    [{ repositories: "unsafe" }, "invalid-array"],
  ] as const) {
    const f = fixture(t, "", { "/installation/repositories": input });
    assert.equal(await f.plan(), 1);
    assert.equal(warnings(f.log).length, 1);
    assert.ok(f.summary().includes(reason));
    assert.equal(f.output(), "");
    assert.doesNotMatch(JSON.stringify([f.log, f.summary()]), /company|unsafe|private/u);
  }
});

test("degraded feeds and marker conflicts each emit a fixed warning without names or response text", async (t) => {
  const f = fixture(t, "codeql,dependabot", {
    [`${org}/code-scanning/alerts`]: new Response("unsafe", { status: 403, headers }),
    [issuePath]: [issue("dependabot"), issue("dependabot")],
  });
  await f.plan();
  assert.equal(f.output(), "");
  assert.equal(warnings(f.log).length, 2);
  assert.match(warnings(f.log).join("\n"), /degraded/iu);
  assert.match(warnings(f.log).join("\n"), /marker/iu);
  assert.doesNotMatch(JSON.stringify([f.log, f.summary()]), /company|unsafe|private/u);
});

test("a failed change does not block later sources or repositories and fails the final result", async (t) => {
  const second = { ...repository, full_name: "company/second" };
  const f = fixture(t, "codeql,dependabot", {
    "/installation/repositories": { repositories: [repository, second] },
    [`${org}/dependabot/alerts`]: [alert, { ...alert, repository: second }],
    "/repos/company/second/issues": [],
  });
  assert.equal(await f.plan(), 0);
  f.writeStatus.push(410, 422, 201);
  assert.equal(await f.apply(), 1);
  assert.deepEqual(
    f.writes.map((write) => write.path),
    [issuePath, issuePath, "/repos/company/second/issues"],
  );
  assert.match(f.summary(), /http-410[\s\S]*http-422[\s\S]*\| 2 \| dependabot \| create/u);
  assert.doesNotMatch(f.summary(), /unsafe|company|private|second/u);
});

test("a failed close never posts a resolution, and a failed comment fails the run", async (t) => {
  for (const statuses of [[503], [200, 404]]) {
    const f = fixture(t, "dependabot", {
      [issuePath]: [issue("dependabot")],
      [`${org}/dependabot/alerts`]: [],
      [`${api}/dependabot/alerts`]: [],
    });
    assert.equal(await f.plan(), 0);
    f.writeStatus.push(...statuses);
    assert.equal(await f.apply(), 1);
    assert.equal(f.writes.length, statuses.length);
    assert.equal(f.writes[0]?.method, "PATCH");
    assert.equal(f.writes[0]?.body.state, "closed");
    assert.match(f.summary(), /http-(503|404)/u);
  }
});

test("an apply budget stop prevents later requests and emits an annotation", async (t) => {
  const f = fixture(t, "codeql,dependabot");
  assert.equal(await f.plan(), 0);
  f.writeStatus.push(429);
  assert.equal(await f.apply(), 1);
  assert.equal(f.writes.length, 1);
  assert.match(warnings(f.log).join("\n"), /budget/iu);
  assert.match(f.summary(), /rate-limited/u);
});

test("an empty incomplete private scan is not usable evidence when the API is denied", async (t) => {
  const f = fixture(
    t,
    "opengrep",
    {
      [`${org}/code-scanning/alerts`]: new Response("unsafe", { status: 403, headers }),
    },
    0,
    false,
  );
  assert.equal(await f.plan(), 1);
  assert.equal(f.output(), "");
  assert.match(f.summary(), /partial-scan[\s\S]*no-usable-sources/u);
  assert.equal(warnings(f.log).length, 1);
});
