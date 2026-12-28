"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  RUN_ID,
  SHA_MAIN,
  createFakeGitHub,
  moduleUrl,
} = require("./check-trusted-trigger-fixtures.cjs");

const MERGE_QUEUE_BOT_ID = 118344674;
const HUMAN_ID = 101;
const STRANGER_ID = 999901;
const TRUSTED_BOT_ID = 201;
const ACTIONS_BOT_ID = 41898282;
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

const push = (payload = {}, options = {}) => ({
  eventName: "push",
  event: { ref: "refs/heads/main", repository: REPOSITORY, ...payload },
  ...options,
});

const optedInPush = (payload = {}, options = {}) =>
  push(payload, { allowMergeQueuePush: true, ...options });

async function reasonFor({ actorId = MERGE_QUEUE_BOT_ID, ...input }) {
  const { evaluateActors } = await import(moduleUrl("actor-gate.mjs"));
  const { GitHubError } = await import(moduleUrl("github-client.mjs"));
  const { Stop } = await import(moduleUrl("pull-checks.mjs"));
  const runAttempt = input.runAttempt ?? "1";
  const { workflow_run: upstream } = input.event;
  const routes = {
    "GET /repos/acme/repo/git/ref/heads/main": {
      ref: "refs/heads/main",
      object: { sha: SHA_MAIN },
    },
    [`GET /repos/acme/repo/compare/${SHA_MAIN}...${SHA_MAIN}`]: {
      status: "identical",
    },
    ...(upstream && { "GET /repos/acme/repo/actions/runs/9001": upstream }),
    [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
      id: Number(RUN_ID),
      run_attempt: Number(runAttempt),
      triggering_actor: { id: actorId },
    },
  };
  try {
    const { reason } = await evaluateActors({
      github: createFakeGitHub(routes, { GitHubError }),
      repository: REPOSITORY.full_name,
      list: { ids: new Set([HUMAN_ID, TRUSTED_BOT_ID]), humans: new Set([HUMAN_ID]) },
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
  ["permitted push", optedInPush()],
]) {
  test(`the merge queue bot may start a ${name} run on its first attempt only`, async () => {
    assert.equal(await reasonFor(input), "ok");
    assert.equal(await reasonFor({ ...input, runAttempt: "2" }), "untrusted-rerunner");
    assert.equal(
      await reasonFor({ ...input, deniedIds: new Set([MERGE_QUEUE_BOT_ID]) }),
      "untrusted-rerunner",
    );
    assert.equal(await reasonFor({ ...input, actorId: STRANGER_ID }), "untrusted-rerunner");
  });
}

test("the merge queue bot is refused on queue branches, forks and dispatches", async () => {
  for (const [name, input] of [
    ["schedule, queue branch", schedule({ ref: `refs/heads/${QUEUE_BRANCH}` })],
    ["workflow_run, queue branch", workflowRun({ head_branch: QUEUE_BRANCH })],
    ["workflow_run, fork", workflowRun({ head_repository: { full_name: "fork/repo" } })],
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

test("a push run refuses the merge queue bot unless the caller opts in", async () => {
  assert.equal(await reasonFor(push()), "untrusted-rerunner", "default");
  assert.equal(await reasonFor(push({}, { allowMergeQueuePush: false })), "untrusted-rerunner");
  assert.equal(await reasonFor({ ...push(), actorId: HUMAN_ID }), "ok");
});

test("an opted-in push run admits the merge queue bot only for the default branch", async () => {
  for (const [name, payload] of [
    ["another branch", { ref: "refs/heads/feature" }],
    ["queue branch", { ref: `refs/heads/${QUEUE_BRANCH}` }],
    ["tag named like the default branch", { ref: "refs/tags/main" }],
    ["short ref", { ref: "main" }],
    ["no ref", { ref: undefined }],
    ["no default branch", { repository: { full_name: REPOSITORY.full_name } }],
    ["no ref and no default branch", { ref: "refs/heads/undefined", repository: undefined }],
    ["another repository", { repository: { ...REPOSITORY, full_name: "fork/repo" } }],
  ]) {
    assert.equal(await reasonFor(optedInPush(payload)), "untrusted-rerunner", name);
  }
  assert.equal(
    await reasonFor(optedInPush({ ref: "refs/heads/feature" }, { ref: "refs/heads/main" })),
    "untrusted-rerunner",
    "the ref option must not replace the pushed ref",
  );
});

test("an opted-in push run admits no other bot, and a person may re-run it", async () => {
  for (const actorId of [TRUSTED_BOT_ID, ACTIONS_BOT_ID]) {
    assert.equal(
      await reasonFor({ ...optedInPush(), actorId }),
      "untrusted-rerunner",
      String(actorId),
    );
  }
  assert.equal(await reasonFor({ ...optedInPush(), actorId: HUMAN_ID, runAttempt: "2" }), "ok");
});
