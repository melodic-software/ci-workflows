"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const moduleUrl = (name) =>
  pathToFileURL(
    path.join(__dirname, "..", "actions", "check-trusted-trigger", name),
  ).href;

const MERGE_QUEUE_BOT_ID = 118344674;
const HUMAN_ID = 101;
const STRANGER_ID = 999901;
const SHA_MAIN = "1".repeat(40);
const RUN_ID = "50000001";
const QUEUE_BRANCH = `gh-readonly-queue/main/pr-7-${SHA_MAIN}`;
const REPOSITORY = {
  full_name: "acme/repo",
  default_branch: "main",
};

const schedule = (options = {}) => ({
  eventName: "schedule",
  event: { repository: REPOSITORY },
  allowSchedule: true,
  ref: "refs/heads/main",
  sha: SHA_MAIN,
  ...options,
});

const workflowRun = (upstream = {}, options = {}) => ({
  eventName: "workflow_run",
  event: {
    repository: REPOSITORY,
    workflow_run: {
      id: 9001,
      run_attempt: 1,
      conclusion: "success",
      event: "push",
      head_branch: "main",
      head_sha: SHA_MAIN,
      path: ".github/workflows/pr-require-checks.yml",
      repository: REPOSITORY,
      head_repository: REPOSITORY,
      ...upstream,
    },
  },
  trustedWorkflowRunPath: ".github/workflows/pr-require-checks.yml",
  ...options,
});

/** The gate reason for a run whose triggering actor is `actorId`. */
async function reasonFor({ actorId = MERGE_QUEUE_BOT_ID, ...input }) {
  const { evaluateActors } = await import(moduleUrl("actor-gate.mjs"));
  const { GitHubError } = await import(moduleUrl("github-client.mjs"));
  const { Stop } = await import(moduleUrl("pull-checks.mjs"));
  const runAttempt = input.runAttempt ?? "1";
  const routes = {
    "/repos/acme/repo/git/ref/heads/main": {
      ref: "refs/heads/main",
      object: { sha: SHA_MAIN },
    },
    [`/repos/acme/repo/compare/${SHA_MAIN}...${SHA_MAIN}`]: {
      status: "identical",
    },
    "/repos/acme/repo/actions/runs/9001": input.event.workflow_run,
    [`/repos/acme/repo/actions/runs/${RUN_ID}`]: {
      id: Number(RUN_ID),
      run_attempt: Number(runAttempt),
      triggering_actor: { id: actorId },
    },
  };
  try {
    const { reason } = await evaluateActors({
      github: async (_method, apiPath) => {
        if (!routes[apiPath]) throw new GitHubError(404, apiPath);
        return structuredClone(routes[apiPath]);
      },
      repository: REPOSITORY.full_name,
      list: { ids: new Set([HUMAN_ID]), humans: new Set([HUMAN_ID]) },
      deniedIds: new Set(),
      requireKind: "human",
      lanesAppId: null,
      appLabel: "",
      appField: null,
      runId: RUN_ID,
      ...input,
      runAttempt,
    });
    return reason;
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return error.reason;
  }
}

for (const [name, input] of [
  ["schedule", schedule()],
  ["workflow_run", workflowRun()],
]) {
  test(`the merge queue bot may start a ${name} run on its first attempt only`, async () => {
    assert.equal(await reasonFor(input), "ok");
    assert.equal(
      await reasonFor({ ...input, runAttempt: "2" }),
      "untrusted-rerunner",
    );
    assert.equal(
      await reasonFor({ ...input, deniedIds: new Set([MERGE_QUEUE_BOT_ID]) }),
      "untrusted-rerunner",
    );
    assert.equal(
      await reasonFor({ ...input, actorId: STRANGER_ID }),
      "untrusted-rerunner",
    );
  });
}

test("the merge queue bot is refused on queue branches, forks and dispatches", async () => {
  for (const [name, input] of [
    ["schedule, queue branch", schedule({ ref: `refs/heads/${QUEUE_BRANCH}` })],
    ["workflow_run, queue branch", workflowRun({ head_branch: QUEUE_BRANCH })],
    [
      "workflow_run, fork",
      workflowRun({ head_repository: { full_name: "fork/repo" } }),
    ],
    [
      "workflow_dispatch",
      {
        eventName: "workflow_dispatch",
        event: { sender: { id: MERGE_QUEUE_BOT_ID, type: "Bot" } },
      },
    ],
  ]) {
    assert.equal(await reasonFor(input), "untrusted-actor", name);
  }
});
