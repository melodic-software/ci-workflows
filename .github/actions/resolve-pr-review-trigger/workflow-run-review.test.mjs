import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { main, resolveReviewTrigger } from "./resolve.mjs";

const require = createRequire(import.meta.url);
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const {
  LANES_BOT,
  LISTED_PERSON,
  STANDARDS_DIR,
} = require("../../scripts/trusted-list-fixture.cjs");

const REPO = "melodic-software/example";
const REPO_ID = "1277265216";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MEMBER = { id: 1, login: "kyle-sexton" };
const RELEASE_BOT = { id: 337859524, login: "melodic-release[bot]" };
const SYNC_BOT = { id: 300666570, login: "melodic-standards-sync[bot]" };
const OUTSIDER = { id: 99, login: "outsider" };
const TRUSTED_IDS = new Set([
  MEMBER.id,
  RELEASE_BOT.id,
  SYNC_BOT.id,
  LISTED_PERSON.databaseId,
  LANES_BOT.databaseId,
]);
const EXEMPT_DOCS = JSON.stringify({ exemptPathsPattern: "docs/.+" });
const VERDICT = `<!-- automation-review-pull-request -->
<!-- automation-review-pull-request:v1 sha=${HEAD} outcome=pass code=pass code_findings=0 security=pass security_findings=0 -->`;

function makePr(overrides = {}) {
  return {
    number: 42,
    state: "open",
    draft: false,
    labels: [],
    user: MEMBER,
    author_association: "MEMBER",
    base: { ref: "main", sha: BASE, repo: { default_branch: "main" } },
    head: {
      sha: HEAD,
      ref: "feat/event-driven",
      repo: { full_name: REPO, id: Number(REPO_ID) },
    },
    ...overrides,
  };
}

function makeWorkflowRun(overrides = {}) {
  return {
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    actor: MEMBER,
    head_branch: "feat/event-driven",
    head_sha: HEAD,
    head_repository: { full_name: REPO, id: Number(REPO_ID) },
    ...overrides,
  };
}

function pagedResponse(items, url) {
  if (items instanceof Error) throw items;
  const page = Number(url.searchParams.get("page"));
  const perPage = Number(url.searchParams.get("per_page"));
  return Response.json(items.slice((page - 1) * perPage, page * perPage));
}

async function resolve({
  pulls = [makePr()],
  comments = [],
  exemptions,
  files = [],
  run = {},
  repository = REPO,
  repositoryId = REPO_ID,
  trustedIds = TRUSTED_IDS,
} = {}) {
  const routes = [];
  const request = async (route) => {
    routes.push(decodeURIComponent(route));
    const url = new URL(route, "https://api.example.invalid");
    if (url.pathname.includes("/contents/")) {
      if (exemptions === undefined) throw new Error("HTTP 404");
      return new Response(exemptions);
    }
    if (url.pathname.endsWith("/files")) return pagedResponse(files, url);
    if (url.pathname.endsWith("/comments")) return pagedResponse(comments, url);
    if (url.pathname.endsWith("/pulls")) return Response.json(pulls);
    throw new Error(`Unexpected route: ${route}`);
  };

  const decision = await resolveReviewTrigger(
    {
      eventName: "workflow_run",
      repository,
      repositoryId,
      trustedIds,
      payload: {
        repository: { default_branch: "main" },
        workflow_run: makeWorkflowRun(run),
      },
    },
    request,
  );
  return { decision, routes };
}

test("successful pull_request workflow_run proceeds with prNumber, headSha, prAuthor, and headRef", async () => {
  const { decision, routes } = await resolve();
  assert.deepEqual(decision, {
    proceed: true,
    reason: "workflow-run-checks-passed",
    prNumber: "42",
    headSha: HEAD,
    prAuthor: "kyle-sexton",
    headRef: "feat/event-driven",
  });
  assert.deepEqual(routes, [
    `/repos/${REPO}/pulls?state=open&head=melodic-software:feat/event-driven`,
    `/repos/${REPO}/issues/42/comments?per_page=100&page=1`,
  ]);
});

test("version-bump PRs from melodic-release[bot] proceed and expose prAuthor and headRef", async () => {
  const pr = makePr({
    user: RELEASE_BOT,
    author_association: "NONE",
    head: {
      sha: HEAD,
      ref: "version-bump/biome",
      repo: { full_name: REPO, id: Number(REPO_ID) },
    },
  });
  const { decision } = await resolve({
    pulls: [pr],
    run: { actor: RELEASE_BOT, head_branch: "version-bump/biome" },
  });
  assert.deepEqual(decision, {
    proceed: true,
    reason: "workflow-run-checks-passed",
    prNumber: "42",
    headSha: HEAD,
    prAuthor: "melodic-release[bot]",
    headRef: "version-bump/biome",
  });
});

test("rejects non-pull_request workflow_run events without API calls", async () => {
  for (const event of ["push", "schedule", "merge_group", "workflow_dispatch"]) {
    const { decision, routes } = await resolve({ run: { event } });
    assert.deepEqual(decision, { proceed: false, reason: "non-pull-request-workflow-run" }, event);
    assert.deepEqual(routes, [], event);
  }
});

test("rejects incomplete or unsuccessful workflow_run events without API calls", async () => {
  for (const run of [
    { status: "requested", conclusion: null },
    { status: "in_progress", conclusion: null },
    { status: "completed", conclusion: "failure" },
    { status: "completed", conclusion: "cancelled" },
    { status: "completed", conclusion: "skipped" },
    { status: "completed", conclusion: null },
  ]) {
    const { decision, routes } = await resolve({ run });
    assert.deepEqual(
      decision,
      { proceed: false, reason: "checks-not-successful" },
      JSON.stringify(run),
    );
    assert.deepEqual(routes, []);
  }
});

test("rejects cross-repository workflow_run events without API calls", async () => {
  for (const headRepository of [
    undefined,
    { full_name: "fork/example", id: Number(REPO_ID) },
    { full_name: REPO, id: 999 },
  ]) {
    const { decision, routes } = await resolve({ run: { head_repository: headRepository } });
    assert.deepEqual(decision, { proceed: false, reason: "cross-repository-pr" });
    assert.deepEqual(routes, []);
  }
});

test("allows head_repository without id when full_name matches", async () => {
  const { decision } = await resolve({
    run: { head_repository: { full_name: REPO } },
  });
  assert.equal(decision.proceed, true);
  assert.equal(decision.reason, "workflow-run-checks-passed");
});

test("rejects invalid head_sha and missing or non-matching pull requests", async () => {
  const badSha = await resolve({ run: { head_sha: "not-a-sha" } });
  assert.deepEqual(badSha.decision, { proceed: false, reason: "invalid-head-sha" });
  assert.deepEqual(badSha.routes, []);

  const noBranch = await resolve({ run: { head_branch: "" } });
  assert.deepEqual(noBranch.decision, { proceed: false, reason: "no-matching-pull-request" });
  assert.deepEqual(noBranch.routes, []);

  for (const pulls of [
    [],
    [makePr({ head: { ...makePr().head, sha: "c".repeat(40) } })],
    [makePr({ base: { ref: "feat/parent", sha: BASE, repo: { default_branch: "main" } } })],
  ]) {
    const { decision } = await resolve({ pulls });
    assert.deepEqual(decision, { proceed: false, reason: "no-matching-pull-request" });
  }
});

test("selects the default-branch PR when a branch has multiple open PRs", async () => {
  const stacked = makePr({
    number: 10,
    base: { ref: "feat/parent", sha: BASE, repo: { default_branch: "main" } },
  });
  const toMain = makePr({ number: 42 });
  const { decision } = await resolve({ pulls: [stacked, toMain] });
  assert.equal(decision.proceed, true);
  assert.equal(decision.prNumber, "42");
});

test("enforces draft, hold-label, same-repo, and release-bot checks on matched PR", async () => {
  for (const [label, scenario, reason] of [
    ["draft PR", { pulls: [makePr({ draft: true })] }, "draft-pr"],
    [
      "hold label",
      { pulls: [makePr({ labels: [{ name: "Do-Not-Merge" }] })] },
      "hold-label-present",
    ],
    [
      "PR head repo mismatch",
      {
        pulls: [
          makePr({
            head: { sha: HEAD, ref: "feat/event-driven", repo: { full_name: "fork/x", id: 99 } },
          }),
        ],
      },
      "cross-repository-pr",
    ],
    [
      "release bot on release/ branch",
      {
        pulls: [
          makePr({
            user: RELEASE_BOT,
            author_association: "NONE",
            head: {
              sha: HEAD,
              ref: "release/v1.0.0",
              repo: { full_name: REPO, id: Number(REPO_ID) },
            },
          }),
        ],
        run: { actor: RELEASE_BOT, head_branch: "release/v1.0.0" },
      },
      "release-bot-pr",
    ],
  ]) {
    const { decision, routes } = await resolve(scenario);
    assert.deepEqual(decision, { proceed: false, reason }, label);
    assert.equal(routes.length, 1, `${label} should not list comments`);
  }
});

test("enforces trusted actor checks on both PR author and workflow_run actor", async () => {
  const untrustedAuthor = await resolve({
    pulls: [makePr({ user: OUTSIDER, author_association: "COLLABORATOR" })],
    run: { actor: MEMBER },
  });
  assert.deepEqual(untrustedAuthor.decision, {
    proceed: false,
    reason: "untrusted-author",
    accountId: OUTSIDER.id,
  });
  assert.equal(untrustedAuthor.routes.length, 1);

  const untrustedSender = await resolve({
    pulls: [makePr({ user: MEMBER, author_association: "MEMBER" })],
    run: { actor: OUTSIDER },
  });
  assert.deepEqual(untrustedSender.decision, {
    proceed: false,
    reason: "untrusted-sender",
    accountId: OUTSIDER.id,
  });
  assert.equal(untrustedSender.routes.length, 1);
});

test("enforces standards-sync-bot exclusion and standardsSyncNeedsReview", async () => {
  const syncPr = makePr({
    user: SYNC_BOT,
    author_association: "NONE",
    changed_files: 1,
    head: {
      sha: HEAD,
      ref: "chore/standards-sync",
      repo: { full_name: REPO, id: Number(REPO_ID) },
    },
  });
  const syncRun = { actor: SYNC_BOT, head_branch: "chore/standards-sync" };

  const withoutFile = await resolve({ pulls: [syncPr], run: syncRun });
  assert.deepEqual(withoutFile.decision, { proceed: false, reason: "standards-sync-bot-pr" });

  const exemptOnly = await resolve({
    pulls: [syncPr],
    run: syncRun,
    exemptions: EXEMPT_DOCS,
    files: [{ filename: "docs/guide.md" }],
  });
  assert.deepEqual(exemptOnly.decision, { proceed: false, reason: "standards-sync-bot-pr" });

  const nonExempt = await resolve({
    pulls: [syncPr],
    run: syncRun,
    exemptions: EXEMPT_DOCS,
    files: [{ filename: "src/index.ts" }],
  });
  assert.deepEqual(nonExempt.decision, {
    proceed: true,
    reason: "standards-sync-needs-review",
    prNumber: "42",
    headSha: HEAD,
    prAuthor: "melodic-standards-sync[bot]",
    headRef: "chore/standards-sync",
  });

  const humanRerun = await resolve({
    pulls: [syncPr],
    run: { actor: MEMBER, head_branch: "chore/standards-sync" },
  });
  assert.equal(humanRerun.decision.proceed, true);
  assert.equal(humanRerun.decision.reason, "workflow-run-checks-passed");
});

test("deduplicates against existing AI verdict comments for the exact headSha", async () => {
  for (const login of ["github-actions[bot]", "melodic-automation-lanes[bot]"]) {
    const { decision } = await resolve({
      comments: [{ user: { login }, body: VERDICT }],
    });
    assert.deepEqual(decision, { proceed: false, reason: "already-reviewed" }, login);
  }

  const pagedComments = [
    ...Array.from({ length: 100 }, (_, i) => ({
      user: { login: "kyle-sexton" },
      body: `note ${i}`,
    })),
    { user: { login: "github-actions[bot]" }, body: VERDICT },
  ];
  const paged = await resolve({ comments: pagedComments });
  assert.deepEqual(paged.decision, { proceed: false, reason: "already-reviewed" });

  const staleSha = await resolve({
    comments: [
      {
        user: { login: "github-actions[bot]" },
        body: VERDICT.replace(HEAD, "f".repeat(40)),
      },
    ],
  });
  assert.equal(staleSha.decision.proceed, true);

  const untrustedVerdict = await resolve({
    comments: [{ user: { login: "someone" }, body: VERDICT }],
  });
  assert.equal(untrustedVerdict.decision.proceed, true);
});

test("main() writes pr-author and head-ref for workflow_run proceed and empty strings on stop", async (t) => {
  const dir = makeTemporaryDirectory("workflow-run-main-");
  const writeAndRun = async ({ workflowRun, pulls, comments = [] }) => {
    const eventFile = path.join(dir, `event-${Math.random().toString(36).slice(2)}.json`);
    const outputFile = path.join(dir, `output-${Math.random().toString(36).slice(2)}`);
    writeFileSync(
      eventFile,
      JSON.stringify({ repository: { default_branch: "main" }, workflow_run: workflowRun }),
    );
    t.mock.method(globalThis, "fetch", async (url) => {
      if (String(url).includes("/comments")) return Response.json(comments);
      return Response.json(pulls);
    });
    await main({
      EVENT_NAME: "workflow_run",
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_OUTPUT: outputFile,
      GITHUB_REPOSITORY: REPO,
      GITHUB_REPOSITORY_ID: REPO_ID,
      STANDARDS_DIR,
    });
    t.mock.restoreAll();
    return Object.fromEntries(
      readFileSync(outputFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
  };

  const ok = await writeAndRun({
    workflowRun: makeWorkflowRun({ actor: { id: LISTED_PERSON.databaseId, login: "listed-dev" } }),
    pulls: [
      makePr({
        user: { id: LISTED_PERSON.databaseId, login: "listed-dev" },
        author_association: "CONTRIBUTOR",
        head: {
          sha: HEAD,
          ref: "feat/listed",
          repo: { full_name: REPO, id: Number(REPO_ID) },
        },
      }),
    ],
  });
  assert.deepEqual(ok, {
    proceed: "true",
    reason: "workflow-run-checks-passed",
    "pr-number": "42",
    "head-sha": HEAD,
    "pr-author": "listed-dev",
    "head-ref": "feat/listed",
  });

  const stopped = await writeAndRun({
    workflowRun: makeWorkflowRun({ conclusion: "failure" }),
    pulls: [],
  });
  assert.deepEqual(stopped, {
    proceed: "false",
    reason: "checks-not-successful",
    "pr-number": "",
    "head-sha": "",
    "pr-author": "",
    "head-ref": "",
  });
});
