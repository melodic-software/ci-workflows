"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const loadEsm = (file) =>
  import(pathToFileURL(path.join(__dirname, file)).href);

const OUTSIDER = {
  author: { __typename: "User", login: "someone" },
  authorAssociation: "NONE",
};
const MEMBER = {
  author: { __typename: "User", login: "member" },
  authorAssociation: "MEMBER",
};
const LANES = {
  author: { __typename: "Bot", login: "melodic-automation-lanes" },
  authorAssociation: "CONTRIBUTOR",
};

const at = (hour) => `2026-12-10T0${hour}:00:00Z`;
const WORK_STATUS = { name: "Work status" };
const markedReady = (hour) => ({
  __typename: "IssueFieldChangedEvent",
  createdAt: at(hour),
  newValue: "agent-ready",
  issueField: WORK_STATUS,
});
const renamed = (hour) => ({
  __typename: "RenamedTitleEvent",
  createdAt: at(hour),
});

/** A ready issue as GitHub returns it; `events` is its timeline. */
const issueBy = (
  author,
  { lastEditedAt = null, events = [markedReady(3)] },
) => ({
  number: 7,
  title: "Current title",
  body: "Current body",
  lastEditedAt,
  timelineItems: { nodes: events },
  labels: { nodes: [] },
  comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
  issueFieldValues: { nodes: [{ name: "agent-ready", field: WORK_STATUS }] },
  ...author,
});

const githubWith = (issue) => ({
  graphql: async (query) => ({
    repository: query.includes("issues(states: OPEN")
      ? { issues: { pageInfo: { hasNextPage: false }, nodes: [issue] } }
      : { issue },
  }),
  rest: {
    issues: {
      get: async () => ({
        data: {
          number: 7,
          state: "open",
          title: "Earlier title",
          body: "Earlier body",
          labels: [],
          user: { type: issue.author?.__typename, login: issue.author?.login },
          author_association: issue.authorAssociation,
        },
      }),
    },
    pulls: { list: async () => ({ data: [] }) },
    actions: {
      getWorkflowRun: async () => ({ data: {} }),
      listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
    },
  },
});

async function runStep(file, name, issue, env) {
  const ops = await loadEsm(file);
  const dir = makeTemporaryDirectory("issue-hold-");
  const payload = path.join(dir, "payload.json");
  await ops[name]({
    github: githubWith(issue),
    context: { repo: { owner: "acme", repo: "demo" }, runId: 1 },
    core: { info() {}, setOutput() {} },
    env: {
      PAYLOAD_FILE: payload,
      CONTEXT_DIR: dir,
      SELECTED_ISSUE: "7",
      RUN_ATTEMPT: "1",
      ...env,
    },
  });
  return JSON.parse(
    fs.readFileSync(
      name === "stageWorkContext" ? path.join(dir, "context.json") : payload,
      "utf8",
    ),
  );
}

const picks = async (file, name, issue, env) =>
  (await runStep(file, name, issue, env)).candidates.map(
    ({ number }) => number,
  );

const PICKERS = [
  ["the work queue", "automation-work-queue.mjs", "fetchCandidateQueue"],
  ["admission", "automation-admission-ops.mjs", "fetchAdmissionState"],
];
const stage = (issue, env) =>
  runStep("automation-work-ops.mjs", "stageWorkContext", issue, env);

for (const [name, issue] of [
  ["whose body changed", issueBy(OUTSIDER, { lastEditedAt: at(4) })],
  [
    "whose title changed",
    issueBy(OUTSIDER, { events: [markedReady(3), renamed(4)] }),
  ],
  [
    "changed in the second it was marked ready",
    issueBy(OUTSIDER, { lastEditedAt: at(3) }),
  ],
  ["with no record of being marked ready", issueBy(OUTSIDER, { events: [] })],
  [
    "by a deleted account, whose body changed",
    issueBy({ author: null }, { lastEditedAt: at(4) }),
  ],
  [
    "by a person with one of our bots' names",
    issueBy(
      { ...LANES, author: { ...LANES.author, __typename: "User" } },
      { lastEditedAt: at(4) },
    ),
  ],
]) {
  for (const [picker, file, step] of PICKERS) {
    test(`${picker} holds an outsider's issue ${name}`, async () => {
      assert.deepEqual(await picks(file, step, issue), []);
      assert.deepEqual(
        await picks(file, step, issue, { EXPLICIT_ISSUE: "7" }),
        [],
      );
    });
  }
  test(`the work context refuses an outsider's issue ${name}`, async () => {
    await assert.rejects(stage(issue), /held for a person/u);
  });
}

for (const [name, issue] of [
  ["an outsider's unchanged issue", issueBy(OUTSIDER, {})],
  [
    "an outsider's issue that was marked ready again after the change",
    issueBy(OUTSIDER, {
      lastEditedAt: at(4),
      events: [markedReady(3), renamed(4), markedReady(5)],
    }),
  ],
  ["a member's changed issue", issueBy(MEMBER, { lastEditedAt: at(4) })],
  ["our own lane's changed issue", issueBy(LANES, { lastEditedAt: at(4) })],
]) {
  for (const [picker, file, step] of PICKERS) {
    test(`${picker} offers ${name}`, async () => {
      assert.deepEqual(await picks(file, step, issue), [7]);
      assert.deepEqual(
        await picks(file, step, issue, { EXPLICIT_ISSUE: "7" }),
        [7],
      );
    });
  }
  test(`the work context takes ${name}`, async () => {
    assert.equal((await stage(issue)).issue_number, 7);
  });
}

test("the work context uses the text it checked", async () => {
  const context = await stage(issueBy(OUTSIDER, {}));
  assert.equal(context.title, "Current title");
  assert.equal(context.body, "Current body");
});

test("a person's manual run takes a changed issue", async () => {
  const issue = issueBy(OUTSIDER, { lastEditedAt: at(4) });
  const env = { IS_MANUAL_DISPATCH: "true", EXPLICIT_ISSUE: "7" };
  for (const [, file, step] of PICKERS) {
    assert.deepEqual(await picks(file, step, issue, env), [7]);
  }
  assert.equal((await stage(issue, env)).issue_number, 7);
});

test("the workflow tells the context step when a person started the run", () => {
  const { jobs } = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/implement-work-item.yml"),
      "utf8",
    ),
  );
  const [fetch, context] = ["work:fetch-queue", "work:stage-context"].map(
    (script) =>
      jobs["select-work-slot"].steps.find(
        (step) => step.with?.script === script,
      ),
  );
  assert.ok(fetch.env.IS_MANUAL_DISPATCH);
  assert.equal(context.env.IS_MANUAL_DISPATCH, fetch.env.IS_MANUAL_DISPATCH);
});
