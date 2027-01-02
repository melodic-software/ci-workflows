import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { zipOf } from "#scripts/zip-fixtures.cjs";

import { run } from "./cli.ts";
import "#scripts/use-text-rules-fixture.cjs";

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
    STANDARDS_DIR: process.env.STANDARDS_DIR,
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
  const rule = { severity: "error", security_severity_level: "critical" };
  const data: Record<string, unknown> = {
    "/installation/repositories": { repositories: [repository] },
    [`${org}/code-scanning/alerts`]: [
      { ...alert, tool: { name: "CodeQL" }, rule },
      { ...alert, number: 94, tool: { name: "Opengrep" }, rule },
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
    [api]: repository,
    "/rate_limit": {},
    ...overrides,
  };
  const writeStatus: number[] = [];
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
      const status = writeStatus.shift();
      return Response.json({ message: "unsafe" }, { headers, ...(status && { status }) });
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
    writeStatus,
    writes,
    reads,
    log,
    summary: () => readFileSync(summary, "utf8"),
    output: () => (existsSync(output) ? readFileSync(output, "utf8") : ""),
    plan: (extra = {}): Promise<number> => run({ ...env, ...extra }, request, writeLog),
    apply: (extra = {}): Promise<number> => {
      env.TRIAGE_TOKEN = "writer";
      return run({ ...env, PHASE: "apply", ...extra }, request, writeLog);
    },
  };
}

export { alert, api, fixture, headers, issue, issuePath, org, repo, repository, workflow };
