import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { assessRedMainRecovery, closeClearedRedMainIssues } from "./automation-red-main-ops.mjs";
import gitFixtures from "./git-fixtures.cjs";
import temporaryDirectories from "./temporary-directories.cjs";
import "./use-text-rules-fixture.cjs";

const CHECK = "PR Require Checks";
const GATE = {
  workflow_id: 77,
  path: ".github/workflows/pr-require-checks.yml",
  head_branch: "main",
};
const REPO = { owner: "melodic-software", repo: "demo" };

function repositoryWithCommits(count) {
  const dir = temporaryDirectories.makeTemporaryDirectory("red-main-ops-");
  const env = {
    PATH: process.env.PATH,
    ...gitFixtures.NO_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) =>
    execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  const shas = Array.from({ length: count }, (_, index) => {
    git("commit", "--quiet", "--allow-empty", "-m", `change (#${index + 1})`);
    return git("rev-parse", "HEAD");
  });
  return { dir, shas };
}

let nextRunId = 1;
function run(event, sha, conclusion, hour, overrides = {}) {
  const time = `2026-12-22T${String(hour).padStart(2, "0")}:00:00Z`;
  return {
    id: nextRunId++,
    ...GATE,
    name: CHECK,
    event,
    head_sha: sha,
    conclusion,
    run_attempt: conclusion === "failure" ? 2 : 1,
    created_at: time,
    updated_at: time,
    ...overrides,
  };
}

function fakeGithub(runs, { openIssues = [], pulls = [] } = {}) {
  const calls = [];
  const jobs = async () => ({
    data: { jobs: [{ id: 1, name: "Unit Tests", conclusion: "failure" }] },
  });
  const created = [];
  const closed = [];
  const pullPages = [];
  const github = {
    paginate: async (list, params, mapPage = ({ data }) => data) => {
      const items = [];
      let isDone = false;
      for (let page = 1; !isDone; page++) {
        const response = await list({ ...params, page });
        isDone = response.data.length < params.per_page;
        items.push(
          ...mapPage(response, () => {
            isDone = true;
          }),
        );
      }
      return items;
    },
    rest: {
      actions: {
        listWorkflowRunsForRepo: async ({ event, per_page }) => ({
          data: { workflow_runs: runs.filter((r) => r.event === event).slice(0, per_page) },
        }),
        getWorkflowRun: async ({ run_id }) => {
          calls.push(["run", run_id]);
          return { data: runs.find((r) => r.id === run_id) };
        },
        getWorkflowRunAttempt: async ({ run_id, attempt_number }) => {
          calls.push(["attempt", run_id, attempt_number]);
          const match = runs.find((r) => r.id === run_id);
          if (!match) throw Object.assign(new Error("missing"), { status: 404 });
          return { data: { ...match, run_attempt: attempt_number } };
        },
        listWorkflowRuns: async ({ workflow_id, event, head_sha, branch, per_page, status }) => {
          calls.push(["list", workflow_id, head_sha]);
          assert.equal(branch, "main");
          const matches = runs.filter(
            (r) =>
              (r.workflow_id === workflow_id || r.path === `.github/workflows/${workflow_id}`) &&
              r.event === event &&
              r.name === CHECK &&
              (status !== "success" || r.conclusion === status) &&
              (!head_sha || head_sha === r.head_sha),
          );
          return {
            data: { total_count: matches.length, workflow_runs: matches.slice(0, per_page) },
          };
        },
        listJobsForWorkflowRun: jobs,
        listJobsForWorkflowRunAttempt: jobs,
      },
      pulls: {
        list: async ({ per_page, page = 1 }) => {
          pullPages.push(page);
          return { data: pulls.slice((page - 1) * per_page, page * per_page) };
        },
      },
      issues: {
        listForRepo: async ({ creator, labels, per_page, page = 1 }) => {
          const matches = openIssues.filter(
            (issue) =>
              (!creator || issue.user.login === creator) &&
              (!labels || (issue.labels ?? []).includes(labels)),
          );
          return { data: matches.slice((page - 1) * per_page, page * per_page) };
        },
        create: async (issue) => {
          created.push(issue);
          return { data: { number: 1 } };
        },
        createComment: async () => {},
        update: async ({ issue_number }) => closed.push(issue_number),
      },
    },
  };
  return { github, created, closed, pullPages, calls };
}

async function assess({ dir, runs, failed, optionsJson = "", pulls, openIssues, override, env }) {
  const outputs = {};
  const warnings = [];
  const { github, created, pullPages, calls } = fakeGithub(runs, { openIssues, pulls });
  override?.(github.rest.actions);
  await assessRedMainRecovery({
    github,
    context: { repo: REPO },
    core: {
      notice() {},
      warning: (message) => warnings.push(message),
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
    env: {
      STANDARDS_DIR: process.env.STANDARDS_DIR,
      REPO_DIR: dir,
      BASE_BRANCH: "main",
      WORKFLOW_NAME: CHECK,
      RUN_ID: String(failed.id),
      RUN_ATTEMPT: String(failed.run_attempt),
      WORKFLOW_ID: String(GATE.workflow_id),
      HEAD_SHA: failed.head_sha,
      BROKER_URL: "https://broker.example.invalid",
      BROKER_AUDIENCE: "lanes",
      OPTIONS_JSON: optionsJson,
      ...env,
    },
  });
  return { outputs, created, issue: created[0]?.body, pullPages, calls, warnings };
}

async function assessSingleCulprit({
  greenEvent = "push",
  listPulls = () => undefined,
  optionsJson,
} = {}) {
  const {
    dir,
    shas: [green, culprit],
  } = repositoryWithCommits(2);
  const failed = run("schedule", culprit, "failure", 9);
  const result = await assess({
    dir,
    runs: [failed, run(greenEvent, green, "success", 1)],
    failed,
    optionsJson,
    pulls: listPulls(culprit),
  });
  return { ...result, culprit };
}

for (const greenEvent of ["push", "schedule"]) {
  test(`a failed scheduled run reverts the only commit since the last green ${greenEvent} run`, async () => {
    const { outputs, culprit } = await assessSingleCulprit({ greenEvent });
    assert.equal(outputs["culprit-sha"], culprit);
    assert.equal(outputs.decision, "auto-revert");
  });
}

const pullsCreated = (count, hoursAgo, overrides = {}) =>
  Array.from({ length: count }, () => ({
    created_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    body: "",
    ...overrides,
  }));
const revertOf = (sha, { head, ...overrides } = {}) => ({
  user: { login: "melodic-automation-lanes[bot]", type: "Bot" },
  body: `<!-- red-main-revert culprit=${sha} -->`,
  head: {
    ref: `red-main-revert/${sha.slice(0, 12)}`,
    repo: { full_name: `${REPO.owner}/${REPO.repo}` },
    ...head,
  },
  ...overrides,
});

test("reverts of the last day count for the daily limit on every page", async () => {
  const { outputs, issue } = await assessSingleCulprit({
    listPulls: () => [...pullsCreated(150, 1), ...pullsCreated(3, 20, revertOf("a".repeat(40)))],
  });
  assert.notEqual(outputs.decision, "auto-revert");
  assert.match(issue, /daily auto-revert cap reached \(3\/3\)/u);
});

test("a commit whose revert is on a later page is not reverted again", async () => {
  const { outputs } = await assessSingleCulprit({
    listPulls: (culprit) => [...pullsCreated(150, 1), ...pullsCreated(1, 2, revertOf(culprit))],
  });
  assert.notEqual(outputs.decision, "auto-revert");
});

for (const [label, overrides] of [
  ["a person", { user: { login: "stranger", type: "User" } }],
  ["a person with the name of the app", { user: { ...revertOf("").user, type: "User" } }],
  ["another app", { user: { login: "stranger[bot]", type: "Bot" } }],
  ["a fork", { head: { repo: { full_name: "stranger/demo" } } }],
  ["a deleted fork", { head: { repo: null } }],
  ["another branch", { head: { ref: "feature" } }],
]) {
  test(`a pull request from ${label} with the text of a revert does not change the decision`, async () => {
    const { outputs } = await assessSingleCulprit({
      listPulls: (culprit) => [
        ...pullsCreated(1, 1, revertOf(culprit, overrides)),
        ...pullsCreated(3, 2, revertOf("a".repeat(40), overrides)),
      ],
    });
    assert.equal(outputs.decision, "auto-revert");
  });
}

test("pull requests from before the last day are not read further", async () => {
  const { outputs, pullPages } = await assessSingleCulprit({
    listPulls: () => [...pullsCreated(150, 1), ...pullsCreated(300, 30, revertOf("a".repeat(40)))],
  });
  assert.equal(outputs.decision, "auto-revert");
  assert.deepEqual(pullPages, [1, 2]);
});

for (const autoRevert of [false, "false"]) {
  test(`auto-revert ${JSON.stringify(autoRevert)} in options-json opens no revert`, async () => {
    const { outputs, culprit } = await assessSingleCulprit({
      optionsJson: JSON.stringify({ "auto-revert": autoRevert }),
    });
    assert.equal(outputs["culprit-sha"], culprit);
    assert.equal(outputs["should-revert"], "false");
  });
}

test("a failed scheduled run with several commits since the last green run is never reverted", async () => {
  const { dir, shas } = repositoryWithCommits(4);
  const failed = run("schedule", shas[3], "failure", 9);
  const { outputs, issue } = await assess({
    dir,
    runs: [failed, run("schedule", shas[0], "success", 1)],
    failed,
  });
  assert.equal(outputs["should-revert"], "false");
  assert.equal(outputs.decision, "fix-forward");
  for (const candidate of shas.slice(1)) {
    assert.ok(issue.includes(candidate.slice(0, 12)), issue);
  }
});

test("a scheduled run that fails on a commit that was green has no culprit", async () => {
  const {
    dir,
    shas: [, tip],
  } = repositoryWithCommits(2);
  const failed = run("schedule", tip, "failure", 9);
  const { outputs } = await assess({ dir, runs: [failed, run("push", tip, "success", 1)], failed });
  assert.equal(outputs["culprit-sha"], "");
  assert.equal(outputs["should-revert"], "false");
  assert.equal(outputs.decision, "fix-forward");
});

test("a newer unfinished run of the failed commit does not hide the failure", async () => {
  const {
    dir,
    shas: [green, culprit],
  } = repositoryWithCommits(2);
  const failed = run("push", culprit, "failure", 8);
  const { outputs } = await assess({
    dir,
    runs: [run("schedule", culprit, null, 9), failed, run("push", green, "success", 1)],
    failed,
  });
  assert.equal(outputs["culprit-sha"], culprit);
});

test("runs of another event or workflow are not a green baseline", async () => {
  const {
    dir,
    shas: [green, middle, tip],
  } = repositoryWithCommits(3);
  const failed = run("schedule", tip, "failure", 9);
  const { outputs } = await assess({
    dir,
    runs: [
      failed,
      run("pull_request", middle, "success", 8),
      run("schedule", middle, "success", 7, { name: "Maintenance Scan" }),
      run("schedule", green, "success", 1),
    ],
    failed,
  });
  assert.equal(outputs["culprit-sha"], "");
});

const RECOVERY_AUTHOR = "github-actions[bot]";

const demotionIssue = (redSha, overrides = {}) => ({
  number: 7,
  user: { login: RECOVERY_AUTHOR },
  body: `<!-- red-main-demotion sha=${redSha} -->`,
  created_at: "2026-12-22T05:00:00Z",
  ...overrides,
});

async function closeClearedWithOutputs({ dir, runs, redSha, reportedAt, openIssues, env = {} }) {
  const outputs = {};
  const { github, closed } = fakeGithub(runs, {
    openIssues: openIssues ?? [demotionIssue(redSha, { created_at: reportedAt })],
  });
  await closeClearedRedMainIssues({
    github,
    context: { repo: REPO },
    core: {
      notice() {},
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
    env: { REPO_DIR: dir, BASE_BRANCH: "main", WORKFLOW_NAME: CHECK, ...env },
  });
  return { closed, outputs };
}

async function closeCleared(options) {
  return (await closeClearedWithOutputs(options)).closed;
}

test("a green scheduled run closes the issue of an earlier red commit", async () => {
  const {
    dir,
    shas: [red, fix],
  } = repositoryWithCommits(2);
  assert.deepEqual(
    await closeCleared({
      dir,
      runs: [run("schedule", fix, "success", 9)],
      redSha: red,
      reportedAt: "2026-12-22T05:00:00Z",
    }),
    [7],
  );
});

test("a green run of another workflow or of an older commit leaves the issue open", async () => {
  const {
    dir,
    shas: [older, red],
  } = repositoryWithCommits(2);
  assert.deepEqual(
    await closeCleared({
      dir,
      runs: [
        run("schedule", red, "success", 10, { name: "Maintenance Scan" }),
        run("schedule", older, "success", 9),
      ],
      redSha: red,
      reportedAt: "2026-12-22T05:00:00Z",
    }),
    [],
  );
});

const lookalikes = (redSha) => [
  demotionIssue(redSha, { number: 8, user: { login: "stranger" } }),
  demotionIssue(redSha, { number: 9, body: `Quoted: <!-- red-main-demotion sha=${redSha} -->` }),
  demotionIssue(redSha, { number: 10, pull_request: {} }),
];

test("a red commit gets one unlabeled issue, and a lookalike does not count", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 9);
  const runs = [failed, run("push", green, "success", 1)];
  const planted = lookalikes(red);

  const first = await assess({ dir, runs, failed, openIssues: planted });
  assert.equal(first.created.length, 1);
  assert.equal("labels" in first.created[0], false);

  const again = await assess({ dir, runs, failed, openIssues: [...planted, demotionIssue(red)] });
  assert.equal(again.created.length, 0);
});

test("a green run closes only the recovery's own issues, past the first page too", async () => {
  const {
    dir,
    shas: [red, fix],
  } = repositoryWithCommits(2);
  const unrelated = Array.from({ length: 100 }, (_, index) =>
    demotionIssue(red, { number: 100 + index, body: "Another report." }),
  );
  assert.deepEqual(
    await closeCleared({
      dir,
      runs: [run("push", fix, "success", 9)],
      openIssues: [...unrelated, ...lookalikes(red), demotionIssue(red)],
    }),
    [7],
  );
});

test("the exact failed attempt survives eviction by 101 unrelated default-branch runs", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 8);
  const unrelated = Array.from({ length: 101 }, () =>
    run("push", red, "success", 9, { workflow_id: 88, name: "Other" }),
  );
  const { outputs, calls } = await assess({
    dir,
    failed,
    runs: [...unrelated, failed, run("push", green, "success", 1)],
  });
  assert.equal(outputs["culprit-sha"], red);
  assert.deepEqual(calls[0], ["attempt", failed.id, 2]);
  assert.ok(calls.some(([kind, workflow]) => kind === "list" && workflow === GATE.workflow_id));
  assert.ok(
    calls.some(([kind, id, attempt]) => kind === "attempt" && id === failed.id && attempt === 1),
  );
});

test("an unavailable attempt cannot borrow a different failure at the same SHA", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("schedule", red, "failure", 9);
  const other = run("push", red, "failure", 8, { html_url: "https://example.org/other" });
  const { outputs, calls, issue } = await assess({
    dir,
    failed,
    runs: [other, run("push", green, "success", 1)],
  });
  assert.equal(outputs["culprit-sha"], "");
  assert.equal(outputs.evidence, "unknown");
  assert.match(issue, /unknown/u);
  assert.doesNotMatch(issue, /example.org\/other/u);
  assert.ok(calls.some(([kind, , sha]) => kind === "list" && sha === red));
});

const MANUAL_DISPATCH = {
  GITHUB_EVENT_NAME: "workflow_dispatch",
  RUN_ATTEMPT: "",
  WORKFLOW_ID: "",
  HEAD_SHA: "",
};

test("a run-ID-only dispatch attributes the verified older commit after main advances", async () => {
  const {
    dir,
    shas: [green, red, tip],
  } = repositoryWithCommits(3);
  const failed = run("push", red, "failure", 9);
  const { outputs, calls, issue, warnings } = await assess({
    dir,
    failed,
    runs: [failed, run("push", green, "success", 1)],
    env: { ...MANUAL_DISPATCH, GITHUB_SHA: tip },
  });
  assert.equal(outputs["culprit-sha"], red);
  assert.deepEqual(calls[0], ["run", failed.id]);
  assert.ok(
    issue.startsWith(`<!-- red-main-demotion sha=${red} -->\n\n## Summary\n\nThe default branch `),
  );
  assert.deepEqual(warnings, []);
});

test("an explicit dispatch SHA must match the run even when it equals the dispatch tip", async () => {
  const {
    dir,
    shas: [red, tip],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 9);
  const { outputs, created, warnings } = await assess({
    dir,
    failed,
    runs: [failed],
    env: { ...MANUAL_DISPATCH, HEAD_SHA: tip, GITHUB_SHA: tip },
  });
  assert.equal(outputs["should-revert"], "false");
  assert.deepEqual(created, []);
  assert.match(outputs.reason, /identity mismatch/u);
  assert.deepEqual(warnings, [`Red-main recovery refused: ${outputs.reason}.`]);
});

test("a run-ID-only dispatch refuses missing or invalid runs without using the dispatch SHA", async () => {
  const {
    dir,
    shas: [red, tip],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 9);
  for (const runs of [
    [],
    [{ ...failed, head_sha: "bad" }],
    [{ ...failed, head_branch: "feature" }],
  ]) {
    const { outputs, created, calls, warnings } = await assess({
      dir,
      failed,
      runs,
      env: { ...MANUAL_DISPATCH, GITHUB_SHA: tip },
    });
    assert.deepEqual(calls, [["run", failed.id]]);
    assert.deepEqual(created, []);
    assert.equal(outputs["should-revert"], "false");
    assert.equal(outputs.evidence, "unknown");
    assert.deepEqual(warnings, [`Red-main recovery refused: ${outputs.reason}.`]);
  }
});

test("a dispatch without run ID or explicit SHA looks up the dispatch tip", async () => {
  const {
    dir,
    shas: [tip],
  } = repositoryWithCommits(1);
  const failed = run("push", tip, "failure", 9);
  const { calls } = await assess({
    dir,
    failed,
    runs: [failed],
    env: { ...MANUAL_DISPATCH, RUN_ID: "", GITHUB_SHA: tip },
  });
  assert.deepEqual(calls[0], ["list", "pr-require-checks.yml", tip]);
});

test("manual SHA lookup filters the gate path before consulting its history", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 9);
  const { outputs, calls } = await assess({
    dir,
    failed,
    runs: [failed, run("push", green, "success", 1)],
    env: { RUN_ID: "", RUN_ATTEMPT: "", WORKFLOW_ID: "" },
  });
  assert.deepEqual(calls[0], ["list", "pr-require-checks.yml", red]);
  assert.equal(outputs["culprit-sha"], red);
});

for (const [label, override] of [
  [
    "truncated jobs",
    (actions) => {
      actions.listJobsForWorkflowRunAttempt = async () => ({
        data: { total_count: 101, jobs: [{ name: "Tests", conclusion: "failure" }] },
      });
    },
  ],
  [
    "truncated history",
    (actions) => {
      const list = actions.listWorkflowRuns;
      actions.listWorkflowRuns = async (query) => {
        const { data } = await list(query);
        return { data: { ...data, total_count: 101 } };
      };
    },
  ],
  [
    "unavailable jobs",
    (actions) => {
      actions.listJobsForWorkflowRunAttempt = async () => {
        throw Object.assign(new Error("outage"), { status: 503 });
      };
    },
  ],
  [
    "missing first attempt",
    (actions) => {
      const get = actions.getWorkflowRunAttempt;
      actions.getWorkflowRunAttempt = async (request) =>
        request.attempt_number === 1 ? { data: null } : get(request);
    },
  ],
]) {
  test(`${label} leaves the culprit unknown even if visible failures overlap`, async () => {
    const {
      dir,
      shas: [green, red],
    } = repositoryWithCommits(2);
    const failed = run("push", red, "failure", 9);
    const { outputs, issue } = await assess({
      dir,
      failed,
      override,
      runs: [failed, run("push", green, "success", 1)],
    });
    assert.equal(outputs.evidence, "unknown");
    assert.equal(outputs["should-revert"], "false");
    assert.equal(outputs["culprit-sha"], "");
    assert.match(issue, /unknown/u);
  });
}

test("a successful first attempt is never reinterpreted as a failure from job names", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 9);
  const { outputs } = await assess({
    dir,
    failed,
    runs: [failed, run("push", green, "success", 1)],
    override(actions) {
      const get = actions.getWorkflowRunAttempt;
      actions.getWorkflowRunAttempt = async (query) => {
        const response = await get(query);
        if (query.attempt_number === 1) response.data.conclusion = "success";
        return response;
      };
    },
  });
  assert.equal(outputs["culprit-sha"], "");
  assert.equal(outputs["should-revert"], "false");
});

test("a mismatched workflow, branch, event or SHA cannot cause recovery writes", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 9);
  for (const mismatch of [
    { workflow_id: 78 },
    { head_branch: "feature" },
    { event: "merge_group" },
    { head_sha: green },
  ]) {
    const { outputs, created } = await assess({
      dir,
      failed,
      runs: [{ ...failed, ...mismatch }, run("push", green, "success", 1)],
    });
    assert.equal(outputs.evidence, "unknown");
    assert.equal(outputs["should-revert"], "false");
    assert.equal(created.length, 0);
  }
});

test("the SHA fallback recovers only the requested attempt after a missing direct read", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 8);
  const { outputs, calls } = await assess({
    dir,
    failed,
    runs: [failed, run("push", green, "success", 1)],
    override(actions) {
      const get = actions.getWorkflowRunAttempt;
      actions.getWorkflowRunAttempt = async (query) => {
        if (query.attempt_number === 2) throw Object.assign(new Error("missing"), { status: 404 });
        return get(query);
      };
    },
  });
  assert.equal(outputs["culprit-sha"], red);
  assert.deepEqual(calls[0], ["list", GATE.workflow_id, red]);
});

test("a superseded attempt cannot initiate a rollback", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 8);
  const { outputs } = await assess({
    dir,
    failed,
    runs: [{ ...failed, run_attempt: 3 }, run("push", green, "success", 1)],
  });
  assert.equal(outputs.evidence, "unknown");
  assert.equal(outputs["culprit-sha"], "");
  assert.equal(outputs["should-revert"], "false");
});

test("a gap after a green-to-red transition leaves attribution unknown", async () => {
  const {
    dir,
    shas: [green, earlier, , red],
  } = repositoryWithCommits(4);
  const failed = run("push", red, "failure", 8);
  const { outputs } = await assess({
    dir,
    failed,
    runs: [failed, run("push", earlier, "failure", 5), run("push", green, "success", 1)],
  });
  assert.equal(outputs.evidence, "unknown");
  assert.equal(outputs["culprit-sha"], "");
});

test("a later main failure prevents closure on an earlier green", async () => {
  const {
    dir,
    shas: [red, fix],
  } = repositoryWithCommits(2);
  const closed = await closeCleared({
    dir,
    redSha: red,
    reportedAt: "2026-12-22T05:00:00Z",
    runs: [run("schedule", fix, "failure", 10), run("push", fix, "success", 9)],
  });
  assert.deepEqual(closed, []);
});

test("an automatic trigger without an attempt never follows a moving run", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 8);
  const { outputs, calls, created } = await assess({
    dir,
    failed,
    runs: [failed, run("push", green, "success", 1)],
    env: { GITHUB_EVENT_NAME: "workflow_run", RUN_ATTEMPT: "" },
  });
  assert.equal(outputs.evidence, "unknown");
  assert.equal(outputs["should-revert"], "false");
  assert.deepEqual(calls, []);
  assert.deepEqual(created, []);
});

test("a job from a different run cannot confirm a shared failing check", async () => {
  const {
    dir,
    shas: [green, red],
  } = repositoryWithCommits(2);
  const failed = run("push", red, "failure", 8);
  const { outputs } = await assess({
    dir,
    failed,
    runs: [failed, run("push", green, "success", 1)],
    override(actions) {
      actions.listJobsForWorkflowRunAttempt = async () => ({
        data: { jobs: [{ run_id: failed.id + 1, name: "Tests", conclusion: "failure" }] },
      });
    },
  });
  assert.equal(outputs.evidence, "unknown");
  assert.equal(outputs["should-revert"], "false");
});

test("a newer cancelled run does not block closing a cleared issue, and only-inconclusive stays unknown", async () => {
  const {
    dir,
    shas: [red, fix],
  } = repositoryWithCommits(2);
  const { closed, outputs } = await closeClearedWithOutputs({
    dir,
    redSha: red,
    reportedAt: "2026-12-22T05:00:00Z",
    runs: [run("schedule", fix, "cancelled", 11), run("push", fix, "success", 9)],
  });
  assert.deepEqual(closed, [7]);
  assert.equal(outputs.evidence, "complete");

  const inconclusive = await closeClearedWithOutputs({
    dir,
    redSha: red,
    reportedAt: "2026-12-22T05:00:00Z",
    runs: [run("schedule", fix, "cancelled", 11), run("push", fix, "skipped", 10)],
  });
  assert.deepEqual(inconclusive.closed, []);
  assert.equal(inconclusive.outputs.evidence, "unknown");
});

test("closure matches a default-named workflow in another file when WORKFLOW_ID is set", async () => {
  const {
    dir,
    shas: [red, fix],
  } = repositoryWithCommits(2);
  const { closed, outputs } = await closeClearedWithOutputs({
    dir,
    redSha: red,
    reportedAt: "2026-12-22T05:00:00Z",
    runs: [
      run("push", fix, "success", 9, {
        workflow_id: 777,
        path: ".github/workflows/custom-checks.yml",
      }),
    ],
    env: { WORKFLOW_ID: "777" },
  });
  assert.deepEqual(closed, [7]);
  assert.equal(outputs.evidence, "complete");
});
