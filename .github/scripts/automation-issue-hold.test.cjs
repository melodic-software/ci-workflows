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

const OUTSIDER = { author: { __typename: "User", login: "someone" }, authorAssociation: "NONE" };
const MEMBER = { author: { __typename: "User", login: "member" }, authorAssociation: "MEMBER" };
const LANES = { author: LANES_BOT, authorAssociation: "CONTRIBUTOR" };

const at = (hour) => `2026-12-10T0${hour}:00:00Z`;
const WORK_STATUS = { name: "Work status" };
const UNLISTED = { __typename: "User", login: "unlisted-person", databaseId: 99 };
const WORKFLOW_BOT = { __typename: "Bot", login: "github-actions", databaseId: 41898282 };
const ordered = (hour, actor = LISTED_PERSON, name = "run:implement") => ({
  __typename: "LabeledEvent",
  createdAt: at(hour),
  label: { name },
  actor,
});
const renamed = (hour) => ({ __typename: "RenamedTitleEvent", createdAt: at(hour) });

const issueBy = (
  author,
  {
    number = 7,
    title = "Current title",
    body = "Current body",
    shown = body,
    lastEditedAt = null,
    events = [ordered(3)],
    labels = ["run:implement"],
    workStatus = "ready",
  },
) => ({
  number,
  title,
  body,
  bodyText: shown,
  lastEditedAt,
  timelineItems: { nodes: events },
  labels: { nodes: labels.map((name) => ({ name })) },
  comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
  issueFieldValues: { nodes: [{ name: workStatus, field: WORK_STATUS }] },
  ...author,
});

const githubWith = (issue, others = []) => ({
  graphql: async (query, { number } = {}) => {
    const issues = [issue, ...others];
    if (query.includes("issues(states: OPEN")) {
      return { repository: { issues: { pageInfo: { hasNextPage: false }, nodes: issues } } };
    }
    const found = issues.find((one) => one.number === number);
    if (query.includes("timelineItems") && found.unreadable) {
      throw new Error("Something went wrong");
    }
    const isMissing = found.missing && query.includes("RENAMED_TITLE_EVENT");
    return { repository: { issue: isMissing ? null : found } };
  },
  paginate: async () => [],
  rest: {
    issues: {
      createComment: async () => ({}),
      get: async ({ mediaType }) => ({
        data: {
          ...(mediaType?.format === "full" && { body_text: "Earlier  body\nshown" }),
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
    core: { info() {}, setOutput() {}, warning: (message) => warnings.push(message) },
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
  ["whose title changed", issueBy(OUTSIDER, { events: [ordered(3), renamed(4)] })],
  ["whose body changed in the second of the order", issueBy(OUTSIDER, { lastEditedAt: at(3) })],
  [
    "whose title changed in the second of the order",
    issueBy(OUTSIDER, { events: [renamed(3), ordered(3)] }),
  ],
  ["with no record of an order", issueBy(OUTSIDER, { events: [] })],
  ["whose order was withdrawn", issueBy(OUTSIDER, { labels: [] })],
  ["that only our own App ordered", issueBy(OUTSIDER, { events: [ordered(3, LANES_BOT)] })],
  [
    "that a bot ordered again after a person",
    issueBy(OUTSIDER, { events: [ordered(3), ordered(5, LANES_BOT)] }),
  ],
  ["that a person outside the list ordered", issueBy(OUTSIDER, { events: [ordered(3, UNLISTED)] })],
  ["that a deleted account ordered", issueBy(OUTSIDER, { events: [ordered(3, null)] })],
  [
    "to which a person added only another label",
    issueBy(OUTSIDER, { events: [ordered(3, LISTED_PERSON, "priority:high")] }),
  ],
  [
    "whose order has no time",
    issueBy(OUTSIDER, { events: [{ ...ordered(3), createdAt: undefined }] }),
  ],
  [
    "whose change has no time",
    issueBy(OUTSIDER, { events: [ordered(3), { ...renamed(4), createdAt: undefined }] }),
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
    "an outsider's issue that was ordered again after the change",
    issueBy(OUTSIDER, { lastEditedAt: at(4), events: [ordered(3), renamed(4), ordered(5)] }),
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
  assert.doesNotMatch(ISSUE_CHANGES_QUERY, /issueFieldValues/u);
});

test("the work context keeps a member's issue as written", async () => {
  const { body } = await stage(issueBy(MEMBER, {}));
  assert.equal(body, "Earlier <!-- hidden --> body\nshown\nnot shown");
});

for (const [name, actor, offered] of [
  ["a listed person", LISTED_PERSON, [7]],
  ["our own App", LANES_BOT, [7]],
  ["an account outside the list", UNLISTED, []],
  ["the workflow bot", WORKFLOW_BOT, []],
  ["another app with the name of our own", { ...LANES_BOT, databaseId: 99 }, []],
  ["a deleted account", null, []],
]) {
  test(`the work queue ${offered.length > 0 ? "offers" : "holds"} a member's issue that ${name} ordered last`, async () => {
    const issue = issueBy(MEMBER, { events: [ordered(2), ordered(3, actor)] });
    for (const env of [{}, { EXPLICIT_ISSUE: "7" }]) {
      const numbers = await picks("automation-work-queue.mjs", "fetchCandidateQueue", issue, env);
      assert.deepEqual(numbers, offered);
    }
  });
}

test("an issue that GitHub returns without its history is held, whoever wrote it", async () => {
  for (const author of [OUTSIDER, MEMBER]) {
    const issue = { ...issueBy(author, {}), missing: true };
    assert.deepEqual(await picks("automation-work-queue.mjs", "fetchCandidateQueue", issue), []);
  }
  const outsiders = { ...issueBy(OUTSIDER, {}), missing: true };
  await assert.rejects(stage(outsiders), /its changes could not be read/u);
});

test("the work context refuses an outsider's issue whose history cannot be read", async () => {
  const unreadable = { ...issueBy(OUTSIDER, {}), unreadable: true };
  await assert.rejects(stage(unreadable), /Something went wrong/u);
});

for (const [name, file, step] of [
  PICKERS[0],
  ["the work context", "automation-work-ops.mjs", "stageWorkContext"],
]) {
  test(`${name} fails and writes nothing to the issue when the list of trusted accounts cannot be read`, async () => {
    const writes = [];
    const github = githubWith(issueBy(MEMBER, {}));
    for (const write of ["createComment", "removeLabel"]) {
      github.rest.issues[write] = async () => writes.push(write);
    }
    const dir = makeTemporaryDirectory("no-trusted-list-");
    const { [step]: run } = await loadEsm(file);
    const outcome = run({
      github,
      context: { repo: { owner: "acme", repo: "demo" }, runId: 1 },
      core: { info() {}, warning() {}, setOutput() {} },
      env: {
        STANDARDS_DIR: dir,
        PAYLOAD_FILE: path.join(dir, "payload.json"),
        CONTEXT_DIR: dir,
        SELECTED_ISSUE: "7",
        RUN_ATTEMPT: "1",
      },
    });
    await assert.rejects(outcome, /The list of trusted accounts could not be read: .*ENOENT/u);
    assert.deepEqual(writes, []);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test("the workflow exempts only an issue that a person named", () => {
  const { jobs } = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/implement-work-item.yml"), "utf8"),
  );
  const [fetch, context] = ["work:fetch-queue", "work:stage-context"].map(
    (operation) =>
      jobs["select-work-slot"].steps.find((step) => step.with?.operation === operation).env,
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
