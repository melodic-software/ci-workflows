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
  repo,
  repository,
  workflow,
} from "./triage-fixture.ts";

test("one org query per feed creates four issues with both Opengrep channels in one", async (t) => {
  const f = fixture(t);
  assert.equal(await f.plan(), 0);
  assert.equal(f.output(), "repositories=private\n");
  assert.equal(f.writes.length, 0);
  assert.equal(f.reads.filter((path) => path.endsWith("/alerts")).length, 3);
  assert.equal(await f.apply(), 0);
  assert.equal(f.writes.length, 4);
  for (const write of f.writes) {
    assert.equal(write.path, issuePath);
    assert.equal(write.method, "POST");
    assert.deepEqual(write.body.labels, ["recurring"]);
    assert.equal(write.body.type, "Task");
  }
  const opengrep = f.writes.find((write) => String(write.body.title).includes("Opengrep"));
  assert.match(String(opengrep?.body.body), /Alert 94[\s\S]*Private scan summaries/u);
  assert.doesNotMatch(JSON.stringify([f.log, f.writes, f.summary()]), /unsafe|reader|writer/u);
  assert.doesNotMatch(f.summary(), /company|private/u);
});
test("manual dry run uses only the selected repo and source and never publishes targets", async (t) => {
  const f = fixture(t, "secret-scanning", { [`${api}/secret-scanning/alerts`]: [alert] });
  assert.equal(await f.plan({ DRY_RUN: "true", REPO: "private" }), 0);
  assert.equal(f.output(), "");
  assert.equal(f.writes.length, 0);
  assert.match(f.summary(), /dry run[\s\S]*secret-scanning \| create/u);
  assert.equal(f.reads.length, 4);
});
test("confirmed empty feed closes before commenting, while 403 and 404 leave other sources intact", async (t) => {
  const f = fixture(t, "codeql,dependabot,secret-scanning", {
    [issuePath]: [issue("dependabot"), issue("secret-scanning"), issue("codeql")],
    [`${org}/code-scanning/alerts`]: new Response("unsafe", { status: 403, headers }),
    [`${org}/secret-scanning/alerts`]: [],
    [`${api}/secret-scanning/alerts`]: new Response("unsafe", { status: 404, headers }),
    [`${org}/dependabot/alerts`]: [],
    [`${api}/dependabot/alerts`]: [],
  });
  assert.equal(await f.plan(), 0);
  assert.equal(await f.apply(), 0);
  assert.deepEqual(
    f.writes.map((w) => [w.method, w.path]),
    [
      ["PATCH", `${issuePath}/12`],
      ["POST", `${issuePath}/12/comments`],
    ],
  );
  assert.match(String(f.writes[1]?.body.body), /resolved or dismissed/u);
  assert.equal(f.writes[0]?.body.state, "closed");
  assert.match(f.summary(), /http-403[\s\S]*http-404/u);
  assert.doesNotMatch(f.summary(), /unsafe/u);
});
test("private scan can reconcile without paid code scanning", async (t) => {
  const f = fixture(t, "opengrep", {
    [`${org}/code-scanning/alerts`]: new Response("", { status: 403, headers }),
    [issuePath]: [issue("opengrep")],
  });
  assert.equal(await f.plan(), 0);
  assert.equal(await f.apply(), 0);
  assert.equal(f.writes[0]?.method, "PATCH");
  assert.match(String(f.writes[0]?.body.body), /Private scan summaries/u);
});
test("an untrusted run cannot clear the private issue", async (t) => {
  const f = fixture(t, "opengrep", {
    [`${org}/code-scanning/alerts`]: [],
    [issuePath]: [issue("opengrep")],
    [`${api}/actions/workflows/maintenance-scan-secrets-and-code.yml/runs`]: {
      workflow_runs: [{ ...workflow, event: "pull_request" }],
    },
  });
  assert.equal(await f.plan(), 1);
  assert.equal(f.output(), "");
  assert.match(f.summary(), /unverified-scan/u);
  assert.ok(!f.reads.includes("/report"));
});
test("budget stops discard plans and invalid inputs cannot broaden the scope", async (t) => {
  const f = fixture(t);
  assert.equal(await f.plan({ TRIAGE_MAX_REQUESTS: "2" }), 1);
  assert.match(f.summary(), /request-cap/u);
  assert.equal(f.reads.length, 2);
  assert.equal(await f.plan({ REPO: "other/project" }), 1);
  assert.equal(await f.plan({ SOURCES: "@unsafe" }), 1);
  assert.equal(f.output(), "");
  assert.equal(f.reads.length, 2);
});

test("a clean private scan closes an artifact-only issue when code scanning is unavailable", async (t) => {
  const f = fixture(
    t,
    "opengrep",
    {
      [`${org}/code-scanning/alerts`]: new Response("", { status: 404, headers }),
      [issuePath]: [issue("opengrep")],
    },
    0,
  );
  assert.equal(await f.plan(), 0);
  assert.equal(await f.apply(), 0);
  assert.equal(f.writes[0]?.body.state, "closed");
});

test("missing or expired evidence cannot replace an issue that includes private results", async (t) => {
  const prior = issue("opengrep");
  prior.body += `\n[Private scan summaries](https://github.com/${repo}/actions/workflows/maintenance-scan-secrets-and-code.yml)`;
  const f = fixture(t, "opengrep", {
    [issuePath]: [prior],
    [`${api}/actions/runs/40/artifacts`]: {
      artifacts: [{ name: "opengrep-triage-1", expired: true }],
    },
  });
  assert.equal(await f.plan(), 1);
  assert.equal(f.output(), "");
  assert.match(f.summary(), /invalid-artifact/u);
});

test("empty partial scans preserve private findings without hiding new API alerts", async (t) => {
  const fresh = fixture(t, "opengrep", {}, 0, false);
  assert.equal(await fresh.plan(), 0);
  assert.match(fresh.summary(), /partial-scan[\s\S]*opengrep \| create/u);
  assert.equal(await fresh.apply(), 0);
  assert.match(String(fresh.writes[0]?.body.body), /Alert 94/u);

  const prior = issue("opengrep");
  prior.body += `\nhttps://github.com/${repo}/actions/workflows/maintenance-scan-secrets-and-code.yml`;
  const existing = fixture(t, "opengrep", { [issuePath]: [prior] }, 0, false);
  assert.equal(await existing.plan(), 0);
  assert.equal(existing.output(), "");
  assert.match(existing.summary(), /"unchanged":1[\s\S]*partial-scan/u);
});

test("an installation below the floor stops before the first chargeable request", async (t) => {
  const f = fixture(t, "", {
    "/rate_limit": Response.json({}, { headers: { "x-ratelimit-remaining": "50" } }),
  });
  assert.equal(await f.plan({ TRIAGE_MIN_REMAINING: "50" }), 1);
  assert.deepEqual(f.reads, ["/rate_limit"]);
  assert.match(f.summary(), /quota-floor/u);
  assert.equal(f.output(), "");
});

test("public secrets produce only an aggregate warning, leaving stale trackers and other feeds alone", async (t) => {
  for (const issues of [[], [issue("secret-scanning")]]) {
    const f = fixture(t, "codeql,secret-scanning,dependabot", {
      "/installation/repositories": { repositories: [{ ...repository, private: false }] },
      [`${org}/secret-scanning/alerts`]: [
        { ...alert, secret_type: "aws_secret_access_key", validity: "active" },
      ],
      [issuePath]: issues,
    });
    assert.equal(await f.plan(), 0);
    assert.equal(await f.apply(), 0);
    assert.deepEqual(
      f.writes.map(({ body }) => body.title),
      ["Review open CodeQL findings", "Review open Dependabot findings"],
    );
    assert.match(f.summary(), /"suppressed":1/u);
    assert.match(f.summary(), /public-secret-suppressed/u);
    assert.doesNotMatch(f.summary(), /\| 1 \| secret-scanning/u);
    assert.ok(f.log.some((line) => /^::warning::.*Security tab privately/u.test(line)));
    assert.doesNotMatch(
      JSON.stringify([f.log, f.summary(), f.writes]),
      /aws_secret|active|unsafe/u,
    );
  }
});

test("public-only secret results never mint a writer, including stale open trackers with no alerts", async (t) => {
  for (const alerts of [[alert], []]) {
    const f = fixture(t, "secret-scanning", {
      "/installation/repositories": { repositories: [{ ...repository, private: false }] },
      [`${org}/secret-scanning/alerts`]: alerts,
      [issuePath]: [issue("secret-scanning")],
    });
    assert.equal(await f.plan(), 0);
    assert.equal(f.output(), "");
    assert.equal(f.reads.includes(`${api}/secret-scanning/alerts`), false);
    assert.equal(
      f.log.some((line) => line.startsWith("::warning::")),
      alerts.length > 0,
    );
  }
});

test("a secret issue update rechecks visibility at apply and fails closed on missing metadata", async (t) => {
  for (const visibility of [true, false, undefined]) {
    const f = fixture(t, "secret-scanning", {
      [issuePath]: [issue("secret-scanning")],
      [api]: { ...repository, private: visibility },
    });
    assert.equal(await f.plan(), 0);
    assert.equal(await f.apply(), visibility === undefined ? 1 : 0);
    assert.equal(f.writes.length, visibility ? 1 : 0);
    if (visibility) assert.equal(f.writes[0]?.method, "PATCH");
    else if (visibility !== undefined) assert.match(f.summary(), /public-secret-suppressed/u);
  }
});

test("valid long and hyphenated API names survive inventory and alert grouping", async (t) => {
  const service = ["task", "orchestrationservice"].join("-");
  const names = [service, "a".repeat(64), "one--two", ".github", "under_score"];
  const repositories = names.map((name) => ({ ...repository, full_name: `company/${name}` }));
  const f = fixture(t, "dependabot", {
    "/installation/repositories": { repositories },
    [`${org}/dependabot/alerts`]: repositories.map((repository) => ({ ...alert, repository })),
    ...Object.fromEntries(repositories.map(({ full_name }) => [`/repos/${full_name}/issues`, []])),
  });
  assert.equal(await f.plan(), 0);
  assert.equal(f.output(), `repositories=${names.join(",")}\n`);
  assert.match(f.summary(), /"create":5/u);
});

test("malformed rows degrade individually and retain the original one-based inventory index", async (t) => {
  const f = fixture(t, "dependabot", {
    "/installation/repositories": {
      repositories: [
        null,
        { ...repository, archived: true },
        { ...repository, full_name: "foreign/project" },
        { ...repository, private: "false" },
        { ...repository, full_name: "company/.." },
        repository,
      ],
    },
    [`${org}/dependabot/alerts`]: [{ ...alert, repository: null }, alert],
    [issuePath]: [null, { ...issue("dependabot"), labels: [{}] }, issue("dependabot")],
  });
  assert.equal(await f.plan(), 0);
  assert.match(f.summary(), /\| 1 \| inventory \| degraded/u);
  assert.match(f.summary(), /\| 3 \| inventory \| degraded/u);
  assert.match(f.summary(), /\| 4 \| inventory \| degraded/u);
  assert.match(f.summary(), /\| 5 \| inventory \| degraded/u);
  assert.match(f.summary(), /\| 6 \| inventory \| degraded/u);
  assert.match(f.summary(), /\| 6 \| dependabot \| update/u);
  assert.equal(await f.apply(), 0);
  assert.equal(f.writes[0]?.method, "PATCH");
});

test("manual filtering retains the original inventory position", async (t) => {
  const f = fixture(t, "dependabot", {
    "/installation/repositories": {
      repositories: [{ ...repository, full_name: "company/other" }, repository],
    },
    [`${api}/dependabot/alerts`]: [alert],
  });
  assert.equal(await f.plan({ REPO: repo }), 0);
  assert.match(f.summary(), /\| 2 \| dependabot \| create/u);
});

test("unknown issue rows prevent duplicate creation without blocking the next repository", async (t) => {
  const second = { ...repository, full_name: "company/second" };
  const f = fixture(t, "dependabot", {
    "/installation/repositories": { repositories: [repository, second] },
    [`${org}/dependabot/alerts`]: [alert, { ...alert, repository: second }],
    [issuePath]: [{ ...issue("dependabot"), number: "unsafe" }],
    "/repos/company/second/issues": [],
  });
  assert.equal(await f.plan(), 0);
  assert.equal(f.output(), "repositories=second\n");
  assert.match(f.summary(), /invalid-id[\s\S]*\| 2 \| dependabot \| create/u);
  assert.doesNotMatch(f.summary(), /unsafe|company/u);
});

test("a public repository and a private one sharing a feed disclose only a suppression total", async (t) => {
  const second = { ...repository, full_name: "company/second", private: false };
  const f = fixture(t, "secret-scanning", {
    "/installation/repositories": { repositories: [repository, second] },
    [`${org}/secret-scanning/alerts`]: [
      alert,
      { ...alert, repository: second, validity: "active" },
    ],
  });
  assert.equal(await f.plan(), 0);
  assert.equal(f.output(), "repositories=private\n");
  assert.equal(await f.apply(), 0);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0]?.path, issuePath);
  assert.doesNotMatch(JSON.stringify([f.log, f.summary()]), /second|active|unsafe/u);
  const suppressions = f.log.filter((line) => line.includes("public-secret-suppressed"));
  assert.equal(suppressions.length, 1);
  assert.deepEqual(JSON.parse(suppressions[0] ?? ""), {
    phase: "plan",
    dryRun: false,
    action: "suppressed",
    reason: "public-secret-suppressed",
    count: 1,
  });
});

test("a malformed alert cannot clear its tracker or discard a sibling repository's feed", async (t) => {
  const second = { ...repository, full_name: "company/second" };
  const f = fixture(t, "dependabot", {
    "/installation/repositories": { repositories: [repository, second] },
    [`${org}/dependabot/alerts`]: [
      { ...alert, number: null },
      { ...alert, repository: second },
    ],
    [issuePath]: [issue("dependabot")],
    [`${api}/dependabot/alerts`]: [],
    "/repos/company/second/issues": [],
  });
  assert.equal(await f.plan(), 0);
  assert.equal(f.output(), "repositories=second\n");
  assert.match(f.summary(), /\| 1 \| dependabot \| degraded \| invalid-id/u);
  assert.doesNotMatch(f.summary(), /\| close \|/u);
});
