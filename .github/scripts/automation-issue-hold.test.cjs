"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { LANES_BOT, LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const loadEsm = (file) => import(pathToFileURL(path.join(__dirname, file)).href);

const OUTSIDER = {
  author: { __typename: "User", login: "someone" },
  authorAssociation: "NONE",
};
const MEMBER = {
  author: { __typename: "User", login: "member" },
  authorAssociation: "MEMBER",
};
const LANES = {
  author: LANES_BOT,
  authorAssociation: "CONTRIBUTOR",
};

const at = (hour) => `2026-12-10T0${hour}:00:00Z`;
const WORK_STATUS = { name: "Work status" };
const PERSON = { __typename: "User" };
const BOT = { __typename: "Bot" };
const markedReady = (hour, actor = PERSON) => ({
  __typename: "IssueFieldChangedEvent",
  createdAt: at(hour),
  actor,
  newValue: "agent-ready",
  issueField: WORK_STATUS,
});
const firstMarkedReady = (hour, actor = PERSON) => ({
  __typename: "IssueFieldAddedEvent",
  createdAt: at(hour),
  actor,
  value: "agent-ready",
  issueField: WORK_STATUS,
});
const renamed = (hour) => ({
  __typename: "RenamedTitleEvent",
  createdAt: at(hour),
});

const issueBy = (
  author,
  {
    number = 7,
    title = "Current title",
    body = "Current body",
    shown = body,
    lastEditedAt = null,
    events = [firstMarkedReady(3)],
    workStatus = "agent-ready",
  },
) => ({
  number,
  title,
  body,
  bodyText: shown,
  lastEditedAt,
  timelineItems: {
    nodes: events,
  },
  labels: { nodes: [] },
  comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
  issueFieldValues: { nodes: [{ name: workStatus, field: WORK_STATUS }] },
  ...author,
});

const githubWith = (issue, others = []) => ({
  graphql: async (query, { number } = {}) => {
    const issues = [issue, ...others];
    if (query.includes("issues(states: OPEN")) {
      return {
        repository: {
          issues: { pageInfo: { hasNextPage: false }, nodes: issues },
        },
      };
    }
    const found = issues.find((one) => one.number === number);
    if (query.includes("timelineItems") && found.unreadable) {
      throw new Error("Something went wrong");
    }
    return { repository: { issue: found } };
  },
  rest: {
    issues: {
      get: async ({ mediaType }) => ({
        data: {
          ...(mediaType?.format === "full" && {
            body_text: "Earlier  body\nshown",
          }),
          number: 7,
          state: "open",
          title: "Earlier title",
          body: "Earlier <!-- hidden --> body\nshown\nnot shown",
          labels: [],
          user: {
            type: issue.author?.__typename,
            login: issue.author?.login,
            id: issue.author?.databaseId,
          },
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

async function runStep(file, name, issue, env, others) {
  const ops = await loadEsm(file);
  const dir = makeTemporaryDirectory("issue-hold-");
  const payload = path.join(dir, "payload.json");
  const warnings = [];
  await ops[name]({
    github: githubWith(issue, others),
    context: { repo: { owner: "acme", repo: "demo" }, runId: 1 },
    core: {
      info() {},
      setOutput() {},
      warning: (message) => warnings.push(message),
    },
    env: {
      STANDARDS_DIR,
      PAYLOAD_FILE: payload,
      CONTEXT_DIR: dir,
      SELECTED_ISSUE: "7",
      RUN_ATTEMPT: "1",
      ...env,
    },
  });
  const result = JSON.parse(
    fs.readFileSync(name === "stageWorkContext" ? path.join(dir, "context.json") : payload, "utf8"),
  );
  return { ...result, warnings };
}

const picks = async (file, name, issue, env) =>
  (await runStep(file, name, issue, env)).candidates.map(({ number }) => number);

const PICKERS = [
  ["the work queue", "automation-work-queue.mjs", "fetchCandidateQueue"],
  ["admission", "automation-admission-ops.mjs", "fetchAdmissionState"],
];
const stage = (issue, env) => runStep("automation-work-ops.mjs", "stageWorkContext", issue, env);

for (const [name, issue] of [
  ["whose body changed", issueBy(OUTSIDER, { lastEditedAt: at(4) })],
  ["whose title changed", issueBy(OUTSIDER, { events: [markedReady(3), renamed(4)] })],
  ["changed in the second it was marked ready", issueBy(OUTSIDER, { lastEditedAt: at(3) })],
  ["with no record of being marked ready", issueBy(OUTSIDER, { events: [] })],
  [
    "that changed and that only a bot marked ready again",
    issueBy(OUTSIDER, {
      lastEditedAt: at(4),
      events: [firstMarkedReady(3), markedReady(5, BOT)],
    }),
  ],
  [
    "that only bots marked ready, with a change in between",
    issueBy(OUTSIDER, {
      lastEditedAt: at(4),
      events: [firstMarkedReady(3, BOT), markedReady(5, BOT)],
    }),
  ],
  [
    "with another field set to the same value",
    issueBy(OUTSIDER, {
      events: [{ ...markedReady(3), issueField: { name: "Priority" } }],
    }),
  ],
  ["by a deleted account, whose body changed", issueBy({ author: null }, { lastEditedAt: at(4) })],
  [
    "by a person with one of our bots' names",
    issueBy({ ...LANES, author: { ...LANES.author, __typename: "User" } }, { lastEditedAt: at(4) }),
  ],
  [
    "by another app with one of our bots' names",
    issueBy({ ...LANES, author: { ...LANES.author, databaseId: 99 } }, { lastEditedAt: at(4) }),
  ],
  [
    "by an outside collaborator, whose body changed",
    issueBy({ ...OUTSIDER, authorAssociation: "COLLABORATOR" }, { lastEditedAt: at(4) }),
  ],
]) {
  for (const [picker, file, step] of PICKERS) {
    test(`${picker} holds an outsider's issue ${name}`, async () => {
      assert.deepEqual(await picks(file, step, issue), []);
      assert.deepEqual(await picks(file, step, issue, { EXPLICIT_ISSUE: "7" }), []);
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
  [
    "a listed person's changed issue",
    issueBy({ author: LISTED_PERSON, authorAssociation: "CONTRIBUTOR" }, { lastEditedAt: at(4) }),
  ],
]) {
  test(`the work queue offers ${name}`, async () => {
    assert.deepEqual(await picks("automation-work-queue.mjs", "fetchCandidateQueue", issue), [7]);
    assert.deepEqual(
      await picks("automation-work-queue.mjs", "fetchCandidateQueue", issue, {
        EXPLICIT_ISSUE: "7",
      }),
      [7],
    );
  });
  test(`the work context takes ${name}`, async () => {
    assert.equal((await stage(issue)).issue_number, 7);
  });
}

for (const [name, issue, expected] of [
  ["holds an outsider's unchanged ready issue", issueBy(OUTSIDER, { workStatus: "ready" }), []],
  [
    "offers a member's changed ready issue",
    issueBy(MEMBER, { lastEditedAt: at(4), workStatus: "ready" }),
    [7],
  ],
  [
    "offers our own lane's changed ready issue",
    issueBy(LANES, { lastEditedAt: at(4), workStatus: "ready" }),
    [7],
  ],
  [
    "offers a listed person's changed ready issue",
    issueBy(
      { author: LISTED_PERSON, authorAssociation: "CONTRIBUTOR" },
      { lastEditedAt: at(4), workStatus: "ready" },
    ),
    [7],
  ],
]) {
  test(`admission ${name}`, async () => {
    assert.deepEqual(
      await picks("automation-admission-ops.mjs", "fetchAdmissionState", issue),
      expected,
    );
    assert.deepEqual(
      await picks("automation-admission-ops.mjs", "fetchAdmissionState", issue, {
        EXPLICIT_ISSUE: "7",
      }),
      expected,
    );
  });
}

test("the work context keeps an HTML comment marker that a title shows", async () => {
  const title = "Text after `<!--` is \u202Elost";
  const context = await stage(issueBy(OUTSIDER, { title }));
  assert.equal(context.title, "Text after `<!--` is lost");
});

test("the work context uses the text it checked, with notes for hidden text", async () => {
  const body = "Fix it.\n<!-- hidden -->\nThanks, @someone";
  const shown = "Fix it.\n\nThanks, @someone";
  const context = await stage(issueBy(OUTSIDER, { body, shown }));
  assert.equal(context.title, "Current title");
  assert.equal(context.body, "Fix it.\n[HTML comment removed]\nThanks, @someone");
});

test("the work queue warns about a held issue and goes on to the next one", async () => {
  for (const held of [
    issueBy(OUTSIDER, { lastEditedAt: at(4) }),
    { ...issueBy(OUTSIDER, {}), unreadable: true },
  ]) {
    const { candidates, warnings } = await runStep(
      "automation-work-queue.mjs",
      "fetchCandidateQueue",
      held,
      {},
      [issueBy(MEMBER, { number: 8 })],
    );
    assert.deepEqual(
      candidates.map(({ number }) => number),
      [8],
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /#7 is held for a person/u);
  }
});

test("a person's manual run takes a changed issue", async () => {
  const issue = issueBy(OUTSIDER, { lastEditedAt: at(4) });
  const env = { IS_MANUAL_DISPATCH: "true", EXPLICIT_ISSUE: "7" };
  for (const [, file, step] of PICKERS) {
    assert.deepEqual(await picks(file, step, issue, env), [7]);
  }
  assert.equal(
    (await stage(issue, env)).body,
    "[formatting and any hidden text removed]\nEarlier  body\nshown",
  );
});

test("the work context uses GitHub's plain text when an outsider's issue hides some", async () => {
  for (const [shown, body] of [
    ["One", "[formatting and any hidden text removed]\nOne"],
    ["", "[formatting and any hidden text removed]"],
    ["One Two", "One\nTwo"],
  ]) {
    const issue = issueBy(OUTSIDER, { body: "One\nTwo", shown });
    assert.equal((await stage(issue)).body, body);
  }
  const { ISSUE_CHANGES_QUERY } = await import("./automation-issue-hold.mjs");
  assert.match(ISSUE_CHANGES_QUERY, /\bbodyText\b/u);
});

test("the work context keeps a member's issue as written", async () => {
  const { body } = await stage(issueBy(MEMBER, {}));
  assert.equal(body, "Earlier <!-- hidden --> body\nshown\nnot shown");
});

test("moving an outsider's issue from agent-ready back to needs-owner-decision re-engages the hold", async () => {
  const { readIssueHold } = await import("./automation-issue-hold.mjs");
  const { readTrustedList } = await import("../actions/check-trusted-trigger/trusted-actors.mjs");
  const trustedList = readTrustedList({ STANDARDS_DIR });
  const movedBack = issueBy(OUTSIDER, {
    events: [
      firstMarkedReady(3),
      {
        __typename: "IssueFieldChangedEvent",
        createdAt: at(4),
        actor: PERSON,
        newValue: "needs-owner-decision",
        issueField: WORK_STATUS,
      },
    ],
  });
  movedBack.issueFieldValues = {
    nodes: [{ name: "needs-owner-decision", field: WORK_STATUS }],
  };
  const holdResult = await readIssueHold({
    github: githubWith(movedBack),
    repo: { owner: "acme", repo: "demo" },
    number: 7,
    author: OUTSIDER.author,
    association: OUTSIDER.authorAssociation,
    trustedList,
  });
  assert.match(holdResult.reason, /needs-owner-decision/u);

  const clearedField = issueBy(OUTSIDER, { events: [firstMarkedReady(3)] });
  clearedField.issueFieldValues = { nodes: [] };
  const clearedResult = await readIssueHold({
    github: githubWith(clearedField),
    repo: { owner: "acme", repo: "demo" },
    number: 7,
    author: OUTSIDER.author,
    association: OUTSIDER.authorAssociation,
    trustedList,
  });
  assert.match(clearedResult.reason, /unset/u);

  const releasedAgain = issueBy(OUTSIDER, {
    events: [
      firstMarkedReady(3),
      {
        __typename: "IssueFieldChangedEvent",
        createdAt: at(4),
        actor: PERSON,
        newValue: "needs-owner-decision",
        issueField: WORK_STATUS,
      },
      markedReady(5),
    ],
  });
  const releasedResult = await readIssueHold({
    github: githubWith(releasedAgain),
    repo: { owner: "acme", repo: "demo" },
    number: 7,
    author: OUTSIDER.author,
    association: OUTSIDER.authorAssociation,
    trustedList,
  });
  assert.equal(releasedResult.reason, "");
});

test("the workflow exempts only an issue that a person named", () => {
  const { jobs } = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/implement-work-item.yml"), "utf8"),
  );
  const [fetch, context] = ["work:fetch-queue", "work:stage-context"].map(
    (script) => jobs["select-work-slot"].steps.find((step) => step.with?.script === script).env,
  );
  assert.equal(fetch.IS_MANUAL_DISPATCH, `\${{ github.event_name == 'workflow_dispatch' }}`);
  assert.equal(
    fetch.EXPLICIT_ISSUE,
    `\${{ steps.opts.outputs.issue-number || steps.opts.outputs.work-item-id }}`,
  );
  assert.equal(
    context.IS_MANUAL_DISPATCH,
    `\${{ github.event_name == 'workflow_dispatch' && (steps.opts.outputs.issue-number || steps.opts.outputs.work-item-id) != '' }}`,
  );
});
