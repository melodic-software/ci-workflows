import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { test } from "node:test";

import { assessRedMainRecovery, closeClearedRedMainIssues } from "./automation-red-main-ops.mjs";
import temporaryDirectories from "./temporary-directories.cjs";

const CHECK = "PR Require Checks";
const REPO = { owner: "melodic-software", repo: "demo" };

function repositoryWithCommits(count) {
  const dir = temporaryDirectories.makeTemporaryDirectory("red-main-ops-");
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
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
  const jobs = async () => ({
    data: { jobs: [{ id: 1, name: "Unit Tests", conclusion: "failure" }] },
  });
  const created = [];
  const closed = [];
  const pullPages = [];
  const github = {
    paginate: async (list, params, mapPage) => {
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
        listWorkflowRunsForRepo: async ({ event }) => ({
          data: { workflow_runs: runs.filter((r) => r.event === event) },
        }),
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
        listForRepo: async () => ({ data: openIssues }),
        create: async (issue) => {
          created.push(issue);
          return { data: { number: 1 } };
        },
        createComment: async () => {},
        update: async ({ issue_number }) => closed.push(issue_number),
      },
    },
  };
  return { github, created, closed, pullPages };
}

async function assess({ dir, runs, failed, optionsJson = "", pulls }) {
  const outputs = {};
  const { github, created, pullPages } = fakeGithub(runs, { pulls });
  await assessRedMainRecovery({
    github,
    context: { repo: REPO },
    core: {
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
    env: {
      REPO_DIR: dir,
      BASE_BRANCH: "main",
      WORKFLOW_NAME: CHECK,
      RUN_ID: String(failed.id),
      HEAD_SHA: failed.head_sha,
      BROKER_URL: "https://broker.example.invalid",
      BROKER_AUDIENCE: "lanes",
      OPTIONS_JSON: optionsJson,
    },
  });
  return { outputs, issue: created[0].body, pullPages };
}

for (const greenEvent of ["push", "schedule"]) {
  test(`a failed scheduled run reverts the only commit since the last green ${greenEvent} run`, async () => {
    const {
      dir,
      shas: [green, culprit],
    } = repositoryWithCommits(2);
    const failed = run("schedule", culprit, "failure", 9);
    const { outputs } = await assess({
      dir,
      runs: [failed, run(greenEvent, green, "success", 1)],
      failed,
    });
    assert.equal(outputs["culprit-sha"], culprit);
    assert.equal(outputs.decision, "auto-revert");
  });
}

const pullsCreated = (count, hoursAgo, body = "") =>
  Array.from({ length: count }, () => ({
    created_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    body,
  }));
const revertOf = (sha) => `<!-- red-main-revert culprit=${sha} -->`;

async function assessWithPulls(listPulls) {
  const {
    dir,
    shas: [green, culprit],
  } = repositoryWithCommits(2);
  const failed = run("schedule", culprit, "failure", 9);
  return assess({
    dir,
    runs: [failed, run("push", green, "success", 1)],
    failed,
    pulls: listPulls(culprit),
  });
}

test("reverts of the last day count for the daily limit on every page", async () => {
  const { outputs, issue } = await assessWithPulls(() => [
    ...pullsCreated(150, 1),
    ...pullsCreated(3, 20, revertOf("a".repeat(40))),
  ]);
  assert.notEqual(outputs.decision, "auto-revert");
  assert.match(issue, /daily auto-revert cap reached \(3\/3\)/u);
});

test("a commit whose revert is on a later page is not reverted again", async () => {
  const { outputs } = await assessWithPulls((culprit) => [
    ...pullsCreated(150, 1),
    ...pullsCreated(1, 2, revertOf(culprit)),
  ]);
  assert.notEqual(outputs.decision, "auto-revert");
});

test("pull requests from before the last day are not read further", async () => {
  const { outputs, pullPages } = await assessWithPulls(() => [
    ...pullsCreated(150, 1),
    ...pullsCreated(300, 30, revertOf("a".repeat(40))),
  ]);
  assert.equal(outputs.decision, "auto-revert");
  assert.deepEqual(pullPages, [1, 2]);
});

for (const autoRevert of [false, "false"]) {
  test(`auto-revert ${JSON.stringify(autoRevert)} in options-json opens no revert`, async () => {
    const {
      dir,
      shas: [green, culprit],
    } = repositoryWithCommits(2);
    const failed = run("schedule", culprit, "failure", 9);
    const { outputs } = await assess({
      dir,
      runs: [failed, run("push", green, "success", 1)],
      failed,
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
  const { outputs } = await assess({
    dir,
    runs: [failed, run("push", tip, "success", 1)],
    failed,
  });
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

async function closeCleared({ dir, runs, redSha, reportedAt }) {
  const outputs = {};
  const { github, closed } = fakeGithub(runs, {
    openIssues: [
      {
        number: 7,
        body: `<!-- red-main-demotion sha=${redSha} -->`,
        created_at: reportedAt,
      },
    ],
  });
  await closeClearedRedMainIssues({
    github,
    context: { repo: REPO },
    core: {
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
    env: { REPO_DIR: dir, BASE_BRANCH: "main", WORKFLOW_NAME: CHECK },
  });
  assert.equal(outputs["closed-count"], String(closed.length));
  return closed;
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
