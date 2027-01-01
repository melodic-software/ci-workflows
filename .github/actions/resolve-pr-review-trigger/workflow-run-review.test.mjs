import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { reviewStatus } from "../_review-verdict/review-status-fixture.mjs";
import { main, resolveReviewTrigger } from "./resolve.mjs";
import { isAlreadyReviewed } from "./workflow-run-review.mjs";

const require = createRequire(import.meta.url);
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const {
  LANES_BOT,
  LISTED_PERSON,
  STANDARDS_DIR,
} = require("../../scripts/trusted-list-fixture.cjs");

const REPO = "melodic-software/example";
const REPO_ID = "1000000001";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const RUN_ID = 5000;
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
const PASSED = reviewStatus("Review outcome: pass");
const FAILED = reviewStatus("Review outcome: fail");
const REFUSED = reviewStatus("NOT reviewed: AI review is down until 2026-12-23T08:00:00Z.");
const VERDICT_JOB = {
  name: "Review Pull Request / Publish Pipeline Verdict",
  conclusion: "success",
};

function makePr(overrides = {}) {
  return {
    number: 42,
    state: "open",
    draft: false,
    labels: [],
    user: MEMBER,
    author_association: "MEMBER",
    base: { ref: "main", sha: BASE, repo: { default_branch: "main" } },
    head: { sha: HEAD, ref: "feat/event-driven", repo: { full_name: REPO, id: Number(REPO_ID) } },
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

function makeReviewRun(overrides = {}) {
  return {
    id: RUN_ID - 1,
    referenced_workflows: [
      {
        path: "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@v1",
        ref: "refs/tags/v1",
      },
    ],
    status: "completed",
    conclusion: "success",
    head_sha: BASE,
    display_title: `PR review ${HEAD}`,
    ...overrides,
  };
}

function pagedResponse(items, url) {
  if (items instanceof Error) throw items;
  const page = Number(url.searchParams.get("page"));
  const perPage = Number(url.searchParams.get("per_page"));
  return Response.json(items.slice((page - 1) * perPage, page * perPage));
}

function createFakeRequest({ pulls, fullPr, statuses, exemptions, files, runs, jobs, routes }) {
  const handlers = [
    [
      (p) => p.includes("/contents/"),
      () => {
        if (exemptions === undefined) {
          throw Object.assign(new Error("HTTP 404"), { status: 404 });
        }
        return new Response(exemptions);
      },
    ],
    [(p) => p.endsWith("/files"), (url) => pagedResponse(files, url)],
    [(p) => p.endsWith("/statuses"), (url) => pagedResponse(statuses, url)],
    [(p) => p.endsWith("/runs"), () => Response.json({ workflow_runs: runs })],
    [(p) => p.endsWith("/jobs"), () => Response.json({ jobs })],
    [(p) => p.endsWith("/pulls"), () => Response.json(pulls)],
    [(p) => /\/pulls\/\d+$/u.test(p), () => Response.json(fullPr ?? pulls[0])],
  ];
  return async (route) => {
    routes.push(decodeURIComponent(route));
    const url = new URL(route, "https://api.example.invalid");
    const match = handlers.find(([predicate]) => predicate(url.pathname));
    if (!match) throw new Error(`Unexpected route: ${route}`);
    return match[1](url);
  };
}

async function resolve({
  pulls = [makePr()],
  fullPr,
  statuses = [],
  exemptions,
  files = [],
  runs = [],
  jobs = [],
  run = {},
  runId = RUN_ID,
  repository = REPO,
  repositoryId = REPO_ID,
  trustedIds = TRUSTED_IDS,
} = {}) {
  const routes = [];
  const request = createFakeRequest({
    pulls,
    fullPr,
    statuses,
    exemptions,
    files,
    runs,
    jobs,
    routes,
  });

  const decision = await resolveReviewTrigger(
    {
      eventName: "workflow_run",
      repository,
      repositoryId,
      trustedIds,
      runId,
      payload: { repository: { default_branch: "main" }, workflow_run: makeWorkflowRun(run) },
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
    `/repos/${REPO}/commits/${HEAD}/statuses?per_page=100&page=1`,
    `/repos/${REPO}/actions/workflows/on-pull-request-review.yml/runs?per_page=100`,
  ]);
});

test("version-bump PRs from melodic-release[bot] proceed and expose prAuthor and headRef", async () => {
  const pr = makePr({
    user: RELEASE_BOT,
    author_association: "NONE",
    head: { sha: HEAD, ref: "version-bump/biome", repo: { full_name: REPO, id: Number(REPO_ID) } },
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
  const { decision } = await resolve({ run: { head_repository: { full_name: REPO } } });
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
    assert.equal(routes.length, 1, `${label} should not list statuses`);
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

test("fetches full PR with changed_files for standards-sync-bot exclusion and fails safe on truncation", async () => {
  const syncListPr = makePr({
    user: SYNC_BOT,
    author_association: "NONE",
    head: {
      sha: HEAD,
      ref: "chore/standards-sync",
      repo: { full_name: REPO, id: Number(REPO_ID) },
    },
  });
  const syncRun = { actor: SYNC_BOT, head_branch: "chore/standards-sync" };

  const withoutFile = await resolve({
    pulls: [syncListPr],
    fullPr: { ...syncListPr, changed_files: 1 },
    run: syncRun,
    files: [{ filename: "src/index.ts", status: "modified" }],
  });
  assert.deepEqual(withoutFile.decision, { proceed: false, reason: "standards-sync-bot-pr" });
  assert.ok(withoutFile.routes.includes(`/repos/${REPO}/pulls/42`));

  const deletion = await resolve({
    pulls: [syncListPr],
    fullPr: { ...syncListPr, changed_files: 1 },
    run: syncRun,
    files: [{ filename: "src/index.ts", status: "removed" }],
  });
  assert.equal(deletion.decision.reason, "standards-sync-needs-review");

  const exemptOnly = await resolve({
    pulls: [syncListPr],
    fullPr: { ...syncListPr, changed_files: 1 },
    run: syncRun,
    exemptions: EXEMPT_DOCS,
    files: [{ filename: "docs/guide.md", status: "modified" }],
  });
  assert.deepEqual(exemptOnly.decision, { proceed: false, reason: "standards-sync-bot-pr" });

  const truncatedFiles = await resolve({
    pulls: [syncListPr],
    fullPr: { ...syncListPr, changed_files: 2 },
    run: syncRun,
    exemptions: EXEMPT_DOCS,
    files: [{ filename: "docs/guide.md", status: "modified" }],
  });
  assert.deepEqual(truncatedFiles.decision, {
    proceed: true,
    reason: "standards-sync-needs-review",
    prNumber: "42",
    headSha: HEAD,
    prAuthor: "melodic-standards-sync[bot]",
    headRef: "chore/standards-sync",
  });

  const nonExempt = await resolve({
    pulls: [syncListPr],
    fullPr: { ...syncListPr, changed_files: 1 },
    run: syncRun,
    exemptions: EXEMPT_DOCS,
    files: [{ filename: "src/index.ts", status: "modified" }],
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
    pulls: [syncListPr],
    run: { actor: MEMBER, head_branch: "chore/standards-sync" },
  });
  assert.equal(humanRerun.decision.proceed, true);
  assert.equal(humanRerun.decision.reason, "workflow-run-checks-passed");
});

test("a commit with a review result is not reviewed again, also behind 100 other statuses", async () => {
  for (const status of [PASSED, FAILED, reviewStatus("Waits for a person: see the review")]) {
    const { decision, routes } = await resolve({ statuses: [status] });
    assert.deepEqual(decision, { proceed: false, reason: "already-reviewed" });
    assert.equal(routes.length, 3);
    assert.equal(
      routes.some((route) => route.includes("/jobs")),
      false,
    );
  }
  const other = reviewStatus("Waits for a person: label needs-human");
  const paged = await resolve({ statuses: [...Array(100).fill(other), PASSED] });
  assert.deepEqual(paged.decision, { proceed: false, reason: "already-reviewed" });

  const untrusted = reviewStatus("Review outcome: pass", { login: "someone" });
  assert.equal((await resolve({ statuses: [untrusted] })).decision.proceed, true);
});

test("deduplicates clean-pass and in-progress review runs without any review status", async () => {
  const workflowRunCleanPass = await resolve({
    runs: [makeReviewRun({ display_title: `Review ${HEAD}` })],
    jobs: [VERDICT_JOB],
  });
  assert.deepEqual(workflowRunCleanPass.decision, { proceed: false, reason: "already-reviewed" });

  const prTriggeredCleanPass = await resolve({
    runs: [makeReviewRun({ head_sha: HEAD, display_title: "On Pull Request Review" })],
    jobs: [VERDICT_JOB],
  });
  assert.deepEqual(prTriggeredCleanPass.decision, { proceed: false, reason: "already-reviewed" });

  const inProgress = await resolve({
    runs: [makeReviewRun({ status: "in_progress", conclusion: null })],
    jobs: [{ name: "Review Pull Request / Code Review", conclusion: null }],
  });
  assert.deepEqual(inProgress.decision, { proceed: false, reason: "already-reviewed" });

  const inProgressContextRunning = await resolve({
    runs: [makeReviewRun({ status: "in_progress", conclusion: null })],
    jobs: [{ name: "Review Pull Request / Resolve PR Context / Resolve", conclusion: null }],
  });
  assert.deepEqual(inProgressContextRunning.decision, {
    proceed: false,
    reason: "already-reviewed",
  });

  const inProgressContextOnly = await resolve({
    runs: [makeReviewRun({ status: "in_progress", conclusion: null })],
    jobs: [
      { name: "Review Pull Request / Resolve PR Context / Resolve", conclusion: "success" },
      { name: "Review Pull Request / Code Review", conclusion: "skipped" },
    ],
  });
  assert.equal(inProgressContextOnly.decision.proceed, true);

  const skippedRun = await resolve({
    runs: [makeReviewRun()],
    jobs: [{ name: "Review Pull Request / Publish Pipeline Verdict", conclusion: "skipped" }],
  });
  assert.equal(skippedRun.decision.proceed, true);

  const failedWithoutStatus = await resolve({
    runs: [makeReviewRun({ conclusion: "failure" })],
    jobs: [{ name: "Review Pull Request / Publish Pipeline Verdict", conclusion: "failure" }],
  });
  assert.equal(failedWithoutStatus.decision.proceed, true);

  const currentOrLaterRun = await resolve({
    runs: [makeReviewRun({ id: RUN_ID }), makeReviewRun({ id: RUN_ID + 1 })],
    jobs: [VERDICT_JOB],
  });
  assert.equal(currentOrLaterRun.decision.proceed, true);
});

test("a run that called another workflow under the review's job names is no review", async () => {
  const foreign = [
    { path: "melodic-software/other/.github/workflows/review-pull-request.yml@main" },
  ];
  for (const scenario of [
    { runs: [makeReviewRun({ referenced_workflows: foreign })], jobs: [VERDICT_JOB] },
    { runs: [makeReviewRun({ referenced_workflows: [] })], jobs: [VERDICT_JOB] },
    {
      runs: [
        makeReviewRun({ status: "in_progress", conclusion: null, referenced_workflows: foreign }),
      ],
      jobs: [{ name: "Review Pull Request / Code Review", conclusion: null }],
    },
  ]) {
    assert.equal((await resolve(scenario)).decision.proceed, true);
  }
});

test("counts a failed review run only when the commit statuses may not be read", async () => {
  const failedRun = {
    runs: [makeReviewRun({ conclusion: "failure" })],
    jobs: [{ name: "Review Pull Request / Publish Pipeline Verdict", conclusion: "failure" }],
  };
  const forged = await resolve({
    ...failedRun,
    statuses: [reviewStatus("Review outcome: fail", { login: "github-actions[bot]" })],
  });
  assert.equal(forged.decision.proceed, true);
  for (const status of [403, 404]) {
    const unreadable = Object.assign(new Error(`HTTP ${status}`), { status });
    const { decision } = await resolve({ ...failedRun, statuses: unreadable });
    assert.deepEqual(decision, { proceed: false, reason: "already-reviewed" });
  }
});

test("a commit that no AI reviewed is reviewed again", async () => {
  for (const status of [REFUSED, reviewStatus("Review outcome: pass (without an AI review)")]) {
    const { decision } = await resolve({
      statuses: [status],
      runs: [makeReviewRun()],
      jobs: [VERDICT_JOB],
    });
    assert.equal(decision.proceed, true, status.description);
  }
});

async function readTogether({ statuses = [], runs = [], late }) {
  const answers = { statuses, runs };
  const waiting = {};
  const arrive = (name) => waiting[name]();
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const request = async (route) => {
    if (route.includes("/jobs")) return Response.json({ jobs: [VERDICT_JOB] });
    const name = route.includes("/statuses") ? "statuses" : "runs";
    await new Promise((resolve) => {
      waiting[name] = resolve;
    });
    if (answers[name] instanceof Error) throw answers[name];
    return Response.json(name === "runs" ? { workflow_runs: runs } : statuses);
  };
  const reviewed = isAlreadyReviewed({
    request,
    repository: REPO,
    headSha: HEAD,
    runId: RUN_ID,
  }).catch((error) => error.message);
  assert.deepEqual(Object.keys(waiting), ["statuses", "runs"]);
  arrive(late === "statuses" ? "runs" : "statuses");
  await settle();
  arrive(late);
  return reviewed;
}

for (const late of ["statuses", "runs"]) {
  test(`statuses and runs are read together and decide the same when the ${late} arrive late`, async () => {
    const reviewed = [makeReviewRun()];
    const failed = (status) => new Error(`HTTP ${status}`);
    for (const [answers, expected] of [
      [{}, false],
      [{ runs: reviewed }, true],
      [{ statuses: [PASSED] }, true],
      [{ statuses: [REFUSED], runs: reviewed }, false],
      [{ runs: failed(502) }, "HTTP 502"],
      [{ statuses: failed(503), runs: reviewed }, "HTTP 503"],
      [{ statuses: failed(503), runs: failed(502) }, "HTTP 503"],
      [{ statuses: [PASSED], runs: failed(502) }, true],
      [{ statuses: [REFUSED], runs: failed(502) }, false],
    ]) {
      assert.equal(await readTogether({ ...answers, late }), expected, JSON.stringify(answers));
    }
  });
}

test("main() writes pr-author and head-ref for workflow_run proceed and empty strings on stop", async (t) => {
  const dir = makeTemporaryDirectory("workflow-run-main-");
  const writeAndRun = async ({ workflowRun, pulls, statuses = [], runs = [] }) => {
    const eventFile = path.join(dir, `event-${Math.random().toString(36).slice(2)}.json`);
    const outputFile = path.join(dir, `output-${Math.random().toString(36).slice(2)}`);
    writeFileSync(
      eventFile,
      JSON.stringify({ repository: { default_branch: "main" }, workflow_run: workflowRun }),
    );
    t.mock.method(globalThis, "fetch", async (url) => {
      const text = String(url);
      if (text.includes("/statuses")) return Response.json(statuses);
      if (text.includes("/runs")) return Response.json({ workflow_runs: runs });
      return Response.json(pulls);
    });
    await main({
      EVENT_NAME: "workflow_run",
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_OUTPUT: outputFile,
      GITHUB_REPOSITORY: REPO,
      GITHUB_REPOSITORY_ID: REPO_ID,
      GITHUB_RUN_ID: String(RUN_ID),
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
        head: { sha: HEAD, ref: "feat/listed", repo: { full_name: REPO, id: Number(REPO_ID) } },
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
