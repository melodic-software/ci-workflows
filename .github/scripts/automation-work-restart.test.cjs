"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  MEMBER,
  at,
  chatter,
  orderedBy,
  readyIssue,
  runStep,
} = require("./automation-work-fixtures.cjs");
const { LISTED_PERSON } = require("./trusted-list-fixture.cjs");

const BOT = { __typename: "Bot", login: "github-actions" };
const REST_BOT = { type: "Bot", login: "github-actions[bot]" };
const LABEL = "run:implement";

async function publish({ comments = [], events = [], result, removeLabel, hour = 2 }) {
  const { publishWork } = await import("../actions/publish-work-result/publish.mjs");
  const posted = [];
  const listEvents = () => {};
  const listComments = () => {};
  const github = {
    request: async (route, { status }) => ({
      data: route.startsWith("GET") ? { state: "open" } : { status: { name: status } },
    }),
    paginate: async (endpoint) => (endpoint === listEvents ? events : comments),
    rest: {
      issues: {
        listEvents,
        listComments,
        removeLabel: removeLabel ?? (async () => ({})),
        createComment: async ({ body }) => posted.push(body),
      },
    },
  };
  const fs = require("node:fs");
  const path = require("node:path");
  const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
  const dir = makeTemporaryDirectory("work-restart-");
  if (result) fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  const { status } = await publishWork({
    github,
    context: { repo: { owner: "acme", repo: "demo" }, runId: 1 },
    core: { info() {}, warning() {}, setOutput() {} },
    env: {
      SELECTED_ISSUE: "7",
      ...(result
        ? { ARTIFACT_NAME: "result.json", OUTPUT_DIR: dir }
        : { RESOLVE_FAILURE_CLASS: "infrastructure" }),
    },
    now: () => Date.parse(at(hour)),
  });
  return { status, posted };
}

const recorded = (body, hour) => ({ body, user: REST_BOT, created_at: at(hour) });
const added = (hour) => ({ event: "labeled", label: { name: LABEL }, created_at: at(hour) });

async function lastFailureComment() {
  const first = await publish({ hour: 1 });
  const last = await publish({ comments: [recorded(first.posted[0], 1)], hour: 2 });
  return { first: first.posted[0], last: last.posted[0] };
}

async function queueAfterFailures(labelHour, { noise = 0 } = {}) {
  const { first, last } = await lastFailureComment();
  const comment = (body, hour) => ({ body, author: BOT, createdAt: at(hour) });
  const issue = readyIssue({
    author: MEMBER,
    authorAssociation: "MEMBER",
    events: [orderedBy(LISTED_PERSON, labelHour)],
    comments: [comment(first, 1), comment(last, 2), ...chatter(noise)],
  });
  const env = { EXPLICIT_ISSUE: "7", IS_MANUAL_DISPATCH: "false" };
  const runs = [];
  for (const [file, name, stepEnv] of [
    ["automation-work-queue.mjs", "fetchCandidateQueue", env],
    ["automation-work-queue.mjs", "fetchCandidateQueue", {}],
    ["automation-admission-ops.mjs", "fetchAdmissionState", {}],
  ]) {
    const { candidates } = await runStep(file, name, issue, undefined, stepEnv);
    runs.push(candidates.map(({ number }) => number));
  }
  return runs;
}

for (const noise of [0, 40]) {
  test(`a label added after the last failure starts the issue again (${noise} later comments)`, async () => {
    const [byEvent, sweep] = await queueAfterFailures(3, { noise });
    assert.deepEqual([byEvent, sweep], [[7], [7]]);
  });
}

test("a label that was there before the last failure starts nothing", async () => {
  assert.deepEqual(await queueAfterFailures(0), [[], [], []]);
});

test("the comment after the last failure names the label, not the manual start", async () => {
  const { last } = await lastFailureComment();
  assert.match(last, /To try once more, add the label `run:implement` again\./u);
  assert.doesNotMatch(last, /by hand|work-implement/u);
});

test("a label that stays after the last failure is to be removed and added again", async () => {
  const { posted } = await publish({
    comments: [recorded("<!-- automation-work-failure class=infrastructure attempt=1 -->", 1)],
    removeLabel: async () => {
      throw Object.assign(new Error("refused"), { status: 502 });
    },
  });
  assert.match(posted[0], /To try once more, remove the label `run:implement` and add it again\./u);
});

test("the first failure after the label was added again is attempt 1", async () => {
  const { first, last } = await lastFailureComment();
  const comments = [recorded(first, 1), recorded(last, 2)];
  const restarted = await publish({ comments, events: [added(3)], hour: 4 });
  assert.equal(restarted.status, "failed");
  assert.match(restarted.posted[0], /class=infrastructure attempt=1 /u);
});

for (const status of ["needs-human", "blocked"]) {
  test(`a start by hand that fails after a ${status} stop still needs a person`, async () => {
    const stopped = await publish({
      result: { status },
      removeLabel: async () => {
        throw Object.assign(new Error("refused"), { status: 502 });
      },
    });
    const failed = await publish({ comments: [recorded(stopped.posted[0], 2)], hour: 3 });
    assert.match(failed.posted[0], /this issue waits for a person/u);
  });
}

for (const [stop, outcome] of [
  ["a needs-human stop", { result: { status: "needs-human" } }],
  [
    "its last failed attempt",
    { comments: [recorded("<!-- automation-work-failure class=infrastructure attempt=1 -->", 1)] },
  ],
]) {
  test(`an unknown author's issue whose label could not be removed after ${stop} is not built again`, async () => {
    const { posted } = await publish({
      ...outcome,
      removeLabel: async () => {
        throw Object.assign(new Error("refused"), { status: 502 });
      },
    });
    const queued = async (comments, orderHour) => {
      const issue = readyIssue({ comments, events: [orderedBy(LISTED_PERSON, orderHour)] });
      const run = await runStep("automation-work-queue.mjs", "fetchCandidateQueue", issue);
      return run.candidates.map(({ number }) => number);
    };
    const stopped = posted.map((body) => ({ body, author: BOT, createdAt: at(2) }));
    assert.deepEqual(await queued([], 1), [7]);
    assert.deepEqual(await queued(stopped, 1), []);
    assert.deepEqual(await queued(stopped, 3), [7]);
  });
}
