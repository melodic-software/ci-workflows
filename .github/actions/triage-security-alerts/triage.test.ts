import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { zipOf } from "#scripts/zip-fixtures.cjs";

import { run } from "./cli.ts";

const owner = "company";
const central = "company/ci-workflows";
const repo = "company/private";
const repository = { full_name: repo, private: true, has_issues: true, default_branch: "main" };
const bot = { login: "app[bot]", type: "Bot" };
const issue = (source: string) => ({
  user: bot,
  number: 12,
  state: "open",
  labels: [{ name: "recurring" }],
  body: `<!-- security-triage:v1 repo=${repo} source=${source} -->`,
});
const path = ".github/workflows/maintenance-scan-secrets-and-code.yml";
const workflow = {
  head_repository: repository,
  head_branch: "main",
  event: "schedule",
  conclusion: "success",
  id: 40,
  run_attempt: 1,
  path,
  referenced_workflows: [{ path: `${central}/${path}@main` }],
};
const alert = {
  repository,
  number: 93,
  state: "open",
  secret: "unsafe-value",
  secret_type_display_name: "@unsafe",
  html_url: "https://unsafe",
};
const headers = { "x-ratelimit-remaining": "999" };
const api = `/repos/${repo}`;
const org = `/orgs/${owner}`;
const issuePath = `${api}/issues`;

function fixture(
  t: TestContext,
  sources = "",
  overrides: Record<string, unknown> = {},
  findings = 1,
  complete = true,
) {
  const dir = mkdtempSync(join(tmpdir(), "security-triage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log: string[] = [];
  const writeLog = (line: string) => log.push(line);
  const summary = join(dir, "summary");
  const output = join(dir, "output");
  const env = {
    RUNNER_TEMP: dir,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_REPOSITORY: central,
    GITHUB_REPOSITORY_OWNER: owner,
    APP_SLUG: "app",
    SOURCES: sources,
    TRIAGE_TOKEN: "reader",
    PHASE: "plan",
    DRY_RUN: "false",
  };
  const artifact = { name: "opengrep-triage-1", id: 17, size_in_bytes: 512, expired: false };
  const doc = {
    version: "2.1.0",
    runs: [
      {
        tool: { driver: { name: "Opengrep" } },
        properties: { complete, fingerprint: "a".repeat(64) },
        results: Array.from({ length: findings }, () => ({ message: { text: "@unsafe" } })),
      },
    ],
  };
  const data: Record<string, unknown> = {
    "/installation/repositories": { repositories: [repository] },
    [`${org}/code-scanning/alerts`]: [
      { ...alert, tool: { name: "CodeQL" } },
      { ...alert, number: 94, tool: { name: "Opengrep" } },
    ],
    [`${org}/dependabot/alerts`]: [alert],
    [`${org}/secret-scanning/alerts`]: [alert],
    [issuePath]: [],
    [`${api}/actions/workflows/maintenance-scan-secrets-and-code.yml/runs`]: {
      workflow_runs: [workflow],
    },
    [`${api}/actions/runs/40/artifacts`]: { artifacts: [artifact] },
    [`${api}/actions/artifacts/17/zip`]: new Response(null, {
      status: 302,
      headers: { ...headers, location: "https://uploads.blob.core.windows.net/report" },
    }),
    "/report": new Response(zipOf("opengrep.sarif", JSON.stringify(doc), 8)),
    "/rate_limit": {},
    ...overrides,
  };
  const reads: string[] = [];
  const writes: { path: string; method: string; body: Record<string, unknown> }[] = [];
  const request: typeof fetch = async (url, options) => {
    const { pathname, searchParams } = new URL(String(url));
    if (pathname === "/report") assert.equal(options?.headers, undefined);
    else
      assert.equal(
        new Headers(options?.headers).get("authorization"),
        `Bearer ${env.TRIAGE_TOKEN}`,
      );
    if (options?.method && options.method !== "GET") {
      assert.equal(env.TRIAGE_TOKEN, "writer");
      writes.push({
        method: options.method,
        path: pathname,
        body: JSON.parse(String(options.body)),
      });
      return Response.json({}, { headers });
    }
    reads.push(pathname);
    if (pathname.endsWith("/alerts")) assert.equal(searchParams.get("state"), "open");
    if (pathname.includes("secret-scanning")) assert.equal(searchParams.get("hide_secret"), "true");
    if (pathname.endsWith("/runs")) assert.equal(searchParams.get("branch"), "main");
    assert.ok(Object.hasOwn(data, pathname), pathname);
    const result = data[pathname];
    return result instanceof Response ? result : Response.json(result, { headers });
  };
  return {
    writes,
    reads,
    log,
    summary: () => readFileSync(summary, "utf8"),
    output: () => (existsSync(output) ? readFileSync(output, "utf8") : ""),
    plan: (extra = {}) => run({ ...env, ...extra }, request, writeLog),
    apply: () => {
      env.TRIAGE_TOKEN = "writer";
      return run({ ...env, PHASE: "apply" }, request, writeLog);
    },
  };
}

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
test("confirmed empty feed comments before closing, while 403 and 404 leave other sources intact", async (t) => {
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
      ["POST", `${issuePath}/12/comments`],
      ["PATCH", `${issuePath}/12`],
    ],
  );
  assert.match(String(f.writes[0]?.body.body), /resolved or dismissed/u);
  assert.equal(f.writes[1]?.body.state, "closed");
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
  assert.equal(await f.plan(), 0);
  assert.equal(f.output(), "");
  assert.match(f.summary(), /unverified-scan/u);
  assert.ok(!f.reads.includes("/report"));
});
test("budget stops discard plans and invalid inputs cannot broaden the scope", async (t) => {
  const f = fixture(t);
  assert.equal(await f.plan({ TRIAGE_MAX_REQUESTS: "2" }), 0);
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
  assert.equal(f.writes.at(-1)?.body.state, "closed");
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
  assert.equal(await f.plan(), 0);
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
  assert.equal(await f.plan({ TRIAGE_MIN_REMAINING: "50" }), 0);
  assert.deepEqual(f.reads, ["/rate_limit"]);
  assert.match(f.summary(), /quota-floor/u);
  assert.equal(f.output(), "");
});
