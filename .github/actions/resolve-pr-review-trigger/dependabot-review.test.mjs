import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

import { DEFAULT_REVIEW_POLICY } from "#automation-core/config";

import { resolveDependabotReview } from "./dependabot-review.mjs";
import { resolveReviewTrigger } from "./resolve.mjs";

const { dependabotReviewsPerDay: DAILY_LIMIT } = DEFAULT_REVIEW_POLICY;

const require = createRequire(import.meta.url);
const {
  DEPENDENCY,
  HEAD,
  commitMessage,
  commitWith,
} = require("../automerge-dependabot/fleet-fixtures.cjs");
const { DEPENDABOT_ID } = require("../automerge-dependabot/gate.cjs");

const REPO = "melodic-software/example";
const REPO_ID = 7;
const RUN_ID = 5000;
const NOW = Date.parse("2026-12-23T12:00:00Z");
const BRANCH = `dependabot/github_actions/${DEPENDENCY}-7`;
const VERDICT = `<!-- automation-review-pull-request -->
<!-- automation-review-pull-request:v1 sha=${HEAD} outcome=fail code=fail -->`;
const tier = (autoMergeUpdates, ecosystems = {}) => ({
  autoMergeUpdates,
  majorGate: "ai-review",
  skipAiReview: autoMergeUpdates.length > 0,
  ecosystems,
});
const POLICY = JSON.stringify({
  trustTiers: {
    own: tier(["patch", "minor"]),
    platform: tier(["patch", "minor"], { "github-actions": ["actions/*"] }),
    ecosystem: tier(["patch", "minor"]),
    community: { ...tier([]), nonMajorGate: "ai-review" },
  },
  autoMerge: { ecosystems: ["github-actions"], reviewOnly: [] },
});

const commitTo = (to, type, author = DEPENDABOT_ID) =>
  commitWith(commitMessage("6.0.0", to, type), { author: { id: author } });
const pull = (overrides = {}) => ({
  number: 42,
  state: "open",
  draft: false,
  labels: [],
  title: `build: bump ${DEPENDENCY} from 6.0.0 to 7.0.0`,
  body: "",
  user: { id: DEPENDABOT_ID, login: "dependabot[bot]" },
  head: { sha: HEAD, ref: BRANCH, repo: { full_name: REPO, id: REPO_ID } },
  base: { ref: "main", sha: "b".repeat(40), repo: { default_branch: "main" } },
  ...overrides,
});
const reviewRun = (sha, id = RUN_ID - 1, actor = { id: DEPENDABOT_ID }) => ({
  id,
  actor,
  display_title: `Dependabot review ${sha}`,
  referenced_workflows: [
    {
      path: "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@v1",
      ref: "refs/tags/v1",
    },
  ],
});
const otherRuns = (count, actor) =>
  Array.from({ length: count }, (_, index) =>
    reviewRun(index.toString(16).padStart(40, "0"), index + 1, actor),
  );

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
const NOT_FOUND = httpError(404);

async function resolve({
  pr = pull(),
  commits = [commitTo("7.0.0", "major")],
  comments = [],
  runs = [],
  total = runs.length,
  jobs = [],
  run = {},
  policyText = POLICY,
  isDependabotReviewEnabled = true,
  config = NOT_FOUND,
  isPrivate = false,
} = {}) {
  const routes = [];
  const request = async (route) => {
    routes.push(decodeURIComponent(route));
    const body = [
      [/\/contents\/automation\.json$/u, config],
      [/\/contents\//u, NOT_FOUND],
      [/\/pulls\?/u, [pr]],
      [/\/commits\?/u, commits],
      [/\/comments\?/u, comments],
      [/\/runs\?/u, { total_count: total, workflow_runs: runs }],
      [/\/jobs\?/u, { total_count: jobs.length, jobs }],
    ].find(([pattern]) => pattern.test(route))[1];
    if (body instanceof Error) throw body;
    return { json: async () => body, text: async () => JSON.stringify(body) };
  };
  const decision = await resolveReviewTrigger(
    {
      eventName: "workflow_run",
      repository: REPO,
      repositoryId: String(REPO_ID),
      payload: {
        repository: { private: isPrivate },
        workflow_run: {
          event: "pull_request",
          actor: { id: DEPENDABOT_ID },
          head_branch: BRANCH,
          head_sha: HEAD,
          ...run,
        },
      },
      policyText,
      runId: RUN_ID,
      isDependabotReviewEnabled,
      now: NOW,
    },
    request,
  );
  return { decision, routes };
}
const reasonOf = async (scenario) => (await resolve(scenario)).decision.reason;

test("an empty policy failure stops the review before reading commits", async (t) => {
  const gate = require("../automerge-dependabot/gate.cjs");
  t.mock.method(gate, "resolvePolicyInputs", () => ({ failure: "" }));
  const { resolveDependabotReview: review } = await import("./dependabot-review.mjs?empty-failure");
  const routes = [];
  await assert.rejects(
    review({
      request: async (route) => {
        routes.push(route);
        return { json: async () => [pull()] };
      },
      repository: REPO,
      payload: {
        workflow_run: {
          event: "pull_request",
          actor: { id: DEPENDABOT_ID },
          head_branch: BRANCH,
          head_sha: HEAD,
        },
      },
      validate: () => ({ proceed: true }),
      policyText: POLICY,
      isDependabotReviewEnabled: true,
    }),
    /Dependabot policy:/u,
  );
  assert.equal(routes.length, 1);
});

test("a Dependabot update that the policy sends to an AI review gets one at its head", async () => {
  const { decision, routes } = await resolve();
  assert.deepEqual(decision, {
    proceed: true,
    reason: "dependabot-review",
    prNumber: "42",
    headSha: HEAD,
    prAuthor: "dependabot[bot]",
    headRef: BRANCH,
  });
  assert.ok(routes[0].endsWith(`&head=melodic-software:${BRANCH}`));
  assert.ok(routes.some((route) => route.includes("created=>=2026-12-22T12:00:00Z")));
});

test("completed Dependabot workflow_run must succeed while requested stays backwards-compatible", async () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", null]) {
    const { decision, routes } = await resolve({ run: { status: "completed", conclusion } });
    assert.deepEqual(decision, { proceed: false, reason: "checks-not-successful" });
    assert.deepEqual(routes, []);
  }
  const succeeded = await resolve({ run: { status: "completed", conclusion: "success" } });
  assert.equal(succeeded.decision.proceed, true);
  assert.equal(succeeded.decision.reason, "dependabot-review");
  assert.equal(succeeded.decision.prAuthor, "dependabot[bot]");
  assert.equal(succeeded.decision.headRef, BRANCH);

  const requested = await resolve({ run: { status: "requested", conclusion: null } });
  assert.equal(requested.decision.proceed, true);
  assert.equal(requested.decision.reason, "dependabot-review");
});

test("no review starts, and nothing is read, where the reviews of Dependabot updates are off", async () => {
  const { decision, routes } = await resolve({ isDependabotReviewEnabled: false });
  assert.equal(decision.reason, "dependabot-review-off");
  assert.deepEqual(routes, []);
});

test("an update that merges without a review, or that the gate refuses, starts none", async () => {
  const minor = [commitTo("6.1.0", "minor")];
  const title = `build: bump ${DEPENDENCY} from 6.0.0 to 6.1.0`;
  for (const scenario of [
    { pr: pull({ title }), commits: minor },
    { commits: [commitTo("7.0.0", "major", 1)] },
    { commits: [{ ...commitTo("7.0.0", "major"), commit: { message: "x" } }] },
  ]) {
    assert.equal(await reasonOf(scenario), "dependabot-needs-no-review");
  }
});

test("only the current head of an open, unheld Dependabot pull request into the default branch counts", async () => {
  const none = "no-current-dependabot-pull-request";
  const head = pull().head;
  for (const [scenario, reason] of [
    [{ run: { event: "workflow_dispatch" } }, "not-a-dependabot-push"],
    [{ run: { actor: { id: 1 } } }, "checks-not-successful"],
    [{ pr: pull({ user: { id: 1 } }) }, none],
    [{ pr: pull({ head: { ...head, sha: "c".repeat(40) } }) }, none],
    [{ pr: pull({ base: { ...pull().base, ref: "release" } }) }, none],
    [{ pr: pull({ draft: true }) }, "draft-pr"],
    [{ pr: pull({ labels: [{ name: "do-not-merge" }] }) }, "hold-label-present"],
    [
      { pr: pull({ head: { ...head, repo: { full_name: "fork/x", id: 9 } } }) },
      "cross-repository-pr",
    ],
  ]) {
    assert.equal(await reasonOf(scenario), reason);
  }
});

test("one head commit gets one review, also when that review failed", async () => {
  for (const login of ["github-actions[bot]", "melodic-automation-lanes[bot]"]) {
    const comments = [{ user: { login }, body: VERDICT }];
    assert.equal(await reasonOf({ comments }), "already-reviewed", login);
  }
  assert.equal(await reasonOf({ runs: [reviewRun(HEAD)] }), "already-started");
  for (const scenario of [
    { runs: [reviewRun(HEAD, RUN_ID), reviewRun(HEAD, RUN_ID + 1)] },
    { comments: [{ user: { login: "someone" }, body: VERDICT }] },
    {
      comments: [
        { user: { login: "github-actions[bot]" }, body: VERDICT.replace(HEAD, "f".repeat(40)) },
      ],
    },
  ]) {
    assert.equal(await reasonOf(scenario), "dependabot-review");
  }
});

test("a review that a limit refused does not use up the review of its commit, a finished one does", async () => {
  const verdict = (outcome) => ({
    user: { login: "melodic-automation-lanes[bot]" },
    body: VERDICT.replace("outcome=fail code=fail", `outcome=${outcome} code=${outcome}`),
  });
  const jobs = [{ name: "Review Pull Request / Code Review", conclusion: "failure" }];
  const ended = [{ ...reviewRun(HEAD), status: "completed" }];
  const running = [{ ...reviewRun(HEAD), status: "in_progress" }];
  const asking = [{ ...reviewRun(HEAD), status: "waiting" }];
  for (const [outcomes, runs, reason] of [
    [["waiting"], ended, "dependabot-review"],
    [["waiting"], asking, "dependabot-review"],
    [["hold"], asking, "already-reviewed"],
    [[], asking, "already-started"],
    [["waiting"], [...ended, ...running], "already-started"],
    [["pass"], ended, "already-reviewed"],
    [["fail"], ended, "already-reviewed"],
    [["hold"], ended, "already-reviewed"],
    [["waiting", "pass"], ended, "already-reviewed"],
    [[], ended, "already-started"],
  ]) {
    const comments = outcomes.map(verdict);
    assert.equal(await reasonOf({ comments, runs, jobs }), reason, outcomes.join());
  }
  const others = otherRuns(DAILY_LIMIT);
  assert.equal(await reasonOf({ comments: [verdict("waiting")], runs: others }), "daily-limit");
});

test("an earlier run that ended without a review does not use up the review of its commit", async () => {
  const runs = [{ ...reviewRun(HEAD), status: "completed" }];
  const skipped = { name: "Review Pull Request", conclusion: "skipped" };
  const resolvedContext = {
    name: "Review Pull Request / Resolve PR Context / Resolve",
    conclusion: "success",
  };
  const reviewed = { name: "Review Pull Request / Code Review", conclusion: "failure" };
  const { decision, routes } = await resolve({ runs, jobs: [skipped] });
  assert.equal(decision.reason, "dependabot-review");
  assert.ok(routes.some((route) => route.includes(`/actions/runs/${RUN_ID - 1}/jobs?filter=all&`)));
  assert.equal(
    await reasonOf({ runs, jobs: [resolvedContext, skipped] }),
    "dependabot-review",
    "a run stopped at inline Resolve PR Context must not count as a started review",
  );
  assert.equal(await reasonOf({ runs, jobs: [skipped, reviewed] }), "already-started");
  const running = [{ ...reviewRun(HEAD), status: "in_progress" }];
  assert.equal(await reasonOf({ runs: running, jobs: [] }), "already-started");
});

test("a finished run that called another workflow under the review's job names is no review", async () => {
  const foreign = {
    status: "completed",
    referenced_workflows: [
      { path: "melodic-software/other/.github/workflows/review-pull-request.yml@main" },
    ],
  };
  const jobs = [{ name: "Review Pull Request / Code Review", conclusion: "success" }];
  const sameCommit = [{ ...reviewRun(HEAD), ...foreign }];
  assert.equal(await reasonOf({ runs: sameCommit, jobs }), "dependabot-review");
  const others = otherRuns(DAILY_LIMIT).map((run) => ({ ...run, ...foreign }));
  assert.equal(await reasonOf({ runs: others, jobs }), "dependabot-review");
});

test("the daily limit stops the review and says so", async (t) => {
  const lines = [];
  t.mock.method(process.stdout, "write", (line) => lines.push(line) > 0);
  const below = await reasonOf({ runs: otherRuns(DAILY_LIMIT - 1) });
  assert.equal(below, "dependabot-review");
  assert.deepEqual(lines, []);
  const full = await reasonOf({ runs: otherRuns(DAILY_LIMIT) });
  const unlisted = await reasonOf({ runs: otherRuns(1), total: 101 });
  t.mock.restoreAll();
  assert.deepEqual([full, unlisted], ["daily-limit", "daily-limit"]);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^::warning::No review of a{40}: /u);
});

const policy = (dependabotReviewsPerDay) => ({
  schemaVersion: 1,
  reviewPolicy: { dependabotReviewsPerDay },
});

test("the daily limit is the one of the repository's default branch", async () => {
  for (const [limit, count, reason] of [
    [2, 1, "dependabot-review"],
    [2, 2, "daily-limit"],
    [DAILY_LIMIT + 5, DAILY_LIMIT, "dependabot-review"],
  ]) {
    const { decision, routes } = await resolve({ config: policy(limit), runs: otherRuns(count) });
    assert.equal(decision.reason, reason);
    assert.ok(routes.includes(`/repos/${REPO}/contents/automation.json`));
  }
});

test("a wrong daily limit starts no review and names its range", async () => {
  await assert.rejects(
    resolve({ config: policy(101) }),
    /dependabotReviewsPerDay: Expected a whole number from 1 to 100, found 101/u,
  );
});

test("a file that cannot be read never turns into the default without a word", async (t) => {
  const lines = [];
  t.mock.method(process.stdout, "write", (line) => lines.push(line) > 0);
  const missing = await reasonOf();
  const silent = lines.length;
  const hidden = await reasonOf({ isPrivate: true, config: httpError(403) });
  t.mock.restoreAll();
  assert.deepEqual([missing, silent, hidden], ["dependabot-review", 0, "dependabot-review"]);
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^::warning::This job may not read automation\.json in a private repository/u,
  );
  await assert.rejects(resolve({ config: httpError(403) }), /403/u);
  await assert.rejects(resolve({ isPrivate: true, config: httpError(502) }), /502/u);
});

test("commits that got no review use up no limit", async () => {
  const runs = otherRuns(DAILY_LIMIT).map((run) => ({ ...run, status: "completed" }));
  const skipped = { name: "Review Pull Request", conclusion: "skipped" };
  const resolvedContext = {
    name: "Review Pull Request / Resolve PR Context / Resolve",
    conclusion: "success",
  };
  const reviewed = { name: "Review Pull Request / Code Review", conclusion: "success" };
  assert.equal(await reasonOf({ runs, jobs: [skipped] }), "dependabot-review");
  assert.equal(await reasonOf({ runs, jobs: [resolvedContext, skipped] }), "dependabot-review");
  assert.equal(await reasonOf({ runs, jobs: [reviewed] }), "daily-limit");
});

test("runs that somebody else caused, also from a fork branch dependabot/x, use up no limit", async () => {
  const { decision, routes } = await resolve({ runs: otherRuns(DAILY_LIMIT, { id: 1 }) });
  assert.equal(decision.reason, "dependabot-review");
  assert.ok(routes.some((route) => route.includes("event=workflow_run&actor=dependabot[bot]&")));
  const direct = await resolveDependabotReview({
    request: async () => {
      throw new Error("should not call API");
    },
    repository: REPO,
    payload: {
      workflow_run: {
        event: "pull_request",
        actor: { id: 1 },
        head_branch: "dependabot/x",
        head_sha: HEAD,
      },
    },
    policyText: POLICY,
    runId: RUN_ID,
    validate: () => ({ proceed: true }),
    isDependabotReviewEnabled: true,
    now: NOW,
  });
  assert.deepEqual(direct, { proceed: false, reason: "not-a-dependabot-push" });
});

test("data that cannot be read starts no review", async () => {
  await assert.rejects(resolve({ comments: new Error("HTTP 502") }), /502/u);
  await assert.rejects(resolve({ policyText: "{}" }), /Dependabot policy: /u);
});

test("a review that Dependabot submitted or dismissed starts no AI review and reads nothing", async () => {
  const workflow_run = { event: "pull_request_review", status: "completed", conclusion: "success" };
  const decision = await resolveReviewTrigger(
    {
      eventName: "workflow_run",
      repository: REPO,
      repositoryId: String(REPO_ID),
      payload: { workflow_run: { ...workflow_run, actor: { id: DEPENDABOT_ID } } },
    },
    async (route) => assert.fail(route),
  );
  assert.deepEqual(decision, { proceed: false, reason: "non-pull-request-workflow-run" });
});
