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
  assert.match(String(opengrep?.body.body), /Alert 94\].* critical[\s\S]*Private scan summaries/u);
  assert.doesNotMatch(JSON.stringify([f.log, f.writes, f.summary()]), /unsafe|reader|writer/u);
  assert.doesNotMatch(f.summary(), /company|private/u);
});
test("manual dry run uses only the selected repo and source and never publishes targets", async (t) => {
  const f = fixture(t, "secret-scanning", { [`${api}/secret-scanning/alerts`]: [alert] });
  assert.equal(await f.plan({ DRY_RUN: "true", REPO: "private" }), 0);
  assert.equal(f.output(), "");
  assert.equal(f.writes.length, 0);
  assert.match(f.summary(), /dry run[\s\S]*"planned":\{"create":1/u);
  assert.doesNotMatch(JSON.stringify([f.log, f.summary()]), /index|company|private|secret|\|/iu);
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
  assert.match(f.summary(), /"degraded_sources":\["codeql","secret-scanning"\]/u);
  assert.doesNotMatch(f.summary(), /unsafe|http-|index|company|private|\|/u);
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
  assert.match(f.summary(), /"degraded_sources":\["opengrep"\]/u);
  assert.ok(!f.reads.includes("/report"));
});
test("budget stops discard plans and invalid inputs cannot broaden the scope", async (t) => {
  const f = fixture(t);
  assert.equal(await f.plan({ TRIAGE_MAX_REQUESTS: "2" }), 1);
  assert.match(f.summary(), /"budget_stopped":true/u);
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
  assert.match(f.summary(), /"degraded_sources":\["opengrep"\]/u);
});

test("empty partial scans preserve private findings without hiding new API alerts", async (t) => {
  const fresh = fixture(t, "opengrep", {}, 0, false);
  assert.equal(await fresh.plan(), 0);
  assert.match(fresh.summary(), /"create":1[\s\S]*"degraded_sources":\["opengrep"\]/u);
  assert.equal(await fresh.apply(), 0);
  assert.match(String(fresh.writes[0]?.body.body), /Alert 94/u);

  const prior = issue("opengrep");
  prior.body += `\nhttps://github.com/${repo}/actions/workflows/maintenance-scan-secrets-and-code.yml`;
  const existing = fixture(t, "opengrep", { [issuePath]: [prior] }, 0, false);
  assert.equal(await existing.plan(), 0);
  assert.equal(existing.output(), "");
  assert.match(existing.summary(), /"noop":1[\s\S]*"degraded_sources":\["opengrep"\]/u);
});

test("an installation below the floor stops before the first chargeable request", async (t) => {
  const f = fixture(t, "", {
    "/rate_limit": Response.json({}, { headers: { "x-ratelimit-remaining": "50" } }),
  });
  assert.equal(await f.plan({ TRIAGE_MIN_REMAINING: "50" }), 1);
  assert.deepEqual(f.reads, ["/rate_limit"]);
  assert.match(f.summary(), /"budget_stopped":true/u);
  assert.equal(f.output(), "");
});

test("public secret checks leave stale trackers and other feeds alone", async (t) => {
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
    assert.match(f.summary(), /"skip":1/u);
    assert.doesNotMatch(JSON.stringify([f.log, f.summary()]), /secret|suppress|::warning::/iu);
    assert.doesNotMatch(
      JSON.stringify([f.log, f.summary(), f.writes]),
      /aws_secret|active|unsafe|Alert 93|\/93/u,
    );
  }
});

test("public secret checks report the same generic skip with or without alerts", async (t) => {
  const results: [string[], string][] = [];
  for (const alerts of [[alert], []]) {
    const f = fixture(t, "secret-scanning", {
      "/installation/repositories": { repositories: [{ ...repository, private: false }] },
      [`${org}/secret-scanning/alerts`]: alerts,
      [issuePath]: [issue("secret-scanning")],
    });
    assert.equal(await f.plan(), 0);
    assert.equal(f.output(), "");
    assert.equal(f.reads.includes(`${api}/secret-scanning/alerts`), false);
    results.push([f.log, f.summary()]);
  }
  assert.deepEqual(results[0], results[1]);
  assert.match(JSON.stringify(results[0]), /skip/u);
  assert.doesNotMatch(
    JSON.stringify(results[0]),
    /secret|suppress|::warning::|index|company|private/iu,
  );
});

test("a public skip cannot hide failure of every eligible source", async (t) => {
  const second = { ...repository, full_name: "company/second", private: false };
  const f = fixture(t, "secret-scanning", {
    "/installation/repositories": { repositories: [repository, second] },
    [`${org}/secret-scanning/alerts`]: new Response("unsafe", { status: 403, headers }),
  });
  assert.equal(await f.plan(), 1);
  assert.equal(f.output(), "");
  assert.match(f.summary(), /"skip":2/u);
  assert.match(f.summary(), /"degraded_sources":\["secret-scanning"\]/u);
  assert.doesNotMatch(
    JSON.stringify([f.log, f.summary()]),
    /unsafe|company|private|second|suppress/iu,
  );
});

test("private tracker details never reach a repository that becomes public before apply", async (t) => {
  const f = fixture(t, "codeql,dependabot,opengrep", {
    [api]: { ...repository, private: false },
    [issuePath]: [issue("dependabot")],
  });
  assert.equal(await f.plan(), 0);
  assert.equal(await f.apply(), 0);
  assert.deepEqual(f.writes, []);
  assert.match(f.summary(), /"applied":\{[^}]*"skip":3/u);
  assert.doesNotMatch(f.summary(), /secret|suppress|company|private/iu);
});

test("a public tracker closes with a safe body after the repository confirms zero alerts", async (t) => {
  const prior = issue("dependabot");
  prior.body += "\n[Alert 731](https://unsafe) critical";
  const f = fixture(t, "dependabot", {
    "/installation/repositories": { repositories: [{ ...repository, private: false }] },
    [issuePath]: [prior],
    [`${org}/dependabot/alerts`]: [],
    [`${api}/dependabot/alerts`]: [],
  });
  assert.equal(await f.plan(), 0);
  assert.ok(f.reads.includes(`${api}/dependabot/alerts`));
  assert.equal(await f.apply(), 0);
  const close = f.writes[0];
  assert.equal(close?.method, "PATCH");
  assert.equal(close.body.state, "closed");
  assert.match(String(close.body.body), /security-triage:v1[\s\S]*\/security\/dependabot\)/u);
  assert.doesNotMatch(String(close.body.body), /731|critical|unsafe/iu);
});

test("a secret issue update rechecks visibility at apply and fails closed on missing metadata", async (t) => {
  for (const [visibility, exit, writes] of [
    [true, 0, 1],
    [false, 0, 0],
    [undefined, 1, 0],
  ] as const) {
    const f = fixture(t, "secret-scanning", {
      [issuePath]: [issue("secret-scanning")],
      [api]: { ...repository, private: visibility },
    });
    assert.equal(await f.plan(), 0);
    assert.equal(await f.apply(), exit);
    assert.equal(f.writes.length, writes);
    if (visibility) assert.equal(f.writes[0]?.method, "PATCH");
    else if (visibility !== undefined) {
      assert.match(f.summary(), /"applied":\{[^}]*"skip":1/u);
      assert.doesNotMatch(JSON.stringify([f.log, f.summary()]), /secret|suppress|::warning::/iu);
    }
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

test("malformed rows degrade once per source without identifying affected targets", async (t) => {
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
  assert.match(f.summary(), /"degraded_sources":\["dependabot","inventory"\]/u);
  assert.match(f.summary(), /"update":1/u);
  assert.doesNotMatch(f.summary(), /\||index|company|private|foreign|invalid-/iu);
  assert.equal(await f.apply(), 0);
  assert.equal(f.writes[0]?.method, "PATCH");
});

test("manual filtering never discloses the inventory position", async (t) => {
  const f = fixture(t, "dependabot", {
    "/installation/repositories": {
      repositories: [{ ...repository, full_name: "company/other" }, repository],
    },
    [`${api}/dependabot/alerts`]: [alert],
  });
  assert.equal(await f.plan({ REPO: repo }), 0);
  assert.equal(f.output(), "repositories=private\n");
  assert.match(f.summary(), /"create":1/u);
  assert.doesNotMatch(f.summary(), /\||index|company|private|dependabot|other/iu);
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
  assert.match(f.summary(), /"create":1[\s\S]*"skip":1/u);
  assert.match(f.summary(), /"degraded_sources":\["inventory"\]/u);
  assert.doesNotMatch(f.summary(), /unsafe|company/u);
});

test("a mixed secret feed reports only generic actions and writes only to the private repo", async (t) => {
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
  assert.match(f.summary(), /"planned":\{"create":1,[^}]*"skip":1/u);
  assert.match(f.summary(), /"applied":\{"create":1,[^}]*"skip":0/u);
  const output = f.log.filter((line) => !line.startsWith("::add-mask::"));
  assert.doesNotMatch(
    JSON.stringify([output, f.summary()]),
    /company|private|second|active|unsafe|index|\||secret|suppress|::warning::/iu,
  );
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
  assert.match(f.summary(), /"degraded_sources":\["dependabot"\]/u);
  assert.match(f.summary(), /"close":0/u);
});
