"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  OUTSIDER,
  MEMBER,
  WORK_STATUS,
  at,
  readyIssue,
  runStep,
} = require("./automation-work-fixtures.cjs");
const { LANES_BOT: LANES } = require("./trusted-list-fixture.cjs");

const labeled = (overrides = {}) =>
  readyIssue({ author: MEMBER, authorAssociation: "MEMBER", ...overrides });
const queue = (issue, env, options) =>
  runStep("automation-work-queue.mjs", "fetchCandidateQueue", issue, options, env);
const BY_LABEL_EVENT = { EXPLICIT_ISSUE: "7", IS_MANUAL_DISPATCH: "false" };
const numbersOf = ({ candidates }) => candidates.map(({ number }) => number);

async function allocate(payload) {
  const { WORK_SIMPLIFY_COMMANDS } = await import(
    "../actions/run-automation-core/commands/work-simplify.ts"
  );
  const log = [];
  const { write } = process.stderr;
  process.stderr.write = (line) => log.push(String(line)) > 0;
  try {
    const { outputs } = new Map(WORK_SIMPLIFY_COMMANDS).get("allocate-wip-slots")({ payload });
    return { selected: outputs["selected-issue"], log: log.join("") };
  } finally {
    process.stderr.write = write;
  }
}

test("a labeled issue is built without any Work status", async () => {
  for (const env of [{}, BY_LABEL_EVENT]) {
    for (const fieldValues of [[], [{ name: "ready", field: WORK_STATUS }]]) {
      const run = await queue(labeled({ fieldValues }), env);
      assert.deepEqual(numbersOf(run), [7]);
      assert.equal((await allocate(run)).selected, "7");
    }
  }
});

test("an issue without the label is not built, whatever its Work status", async () => {
  const issue = readyIssue({ author: MEMBER, authorAssociation: "MEMBER", labels: [] });
  assert.deepEqual(numbersOf(await queue(issue)), []);
  const run = await queue(issue, BY_LABEL_EVENT);
  assert.deepEqual(numbersOf(run), []);
  assert.match(run.messages.join("\n"), /#7: it has no run:implement label/u);
});

for (const [name, overrides, reason] of [
  ["is closed", { state: "CLOSED" }, /#7: work item is closed/u],
  [
    "has a hold label",
    { labels: [{ name: "run:implement" }, { name: "do-not-merge" }] },
    /#7: .*hold label/u,
  ],
  [
    "is held for a person",
    { author: OUTSIDER, authorAssociation: "NONE", events: [] },
    /#7 is held for a person/u,
  ],
  [
    "is blocked by an open issue",
    { blockedBy: { nodes: [{ number: 99, state: "OPEN" }] } },
    /#7: blocked by open dependency/u,
  ],
  [
    "has open sub-issues",
    { subIssuesSummary: { total: 3, completed: 1 } },
    /#7: parent issue has 2 open sub-issue/u,
  ],
  [
    "has the size large",
    { fieldValues: [{ name: "large", field: { name: "Size" } }] },
    /#7: Size is 'large'/u,
  ],
  [
    "failed as often as it may",
    {
      comments: [
        {
          author: LANES,
          createdAt: at(4),
          body: "<!-- automation-work-failure class=infrastructure attempt=2 -->",
        },
      ],
    },
    /#7: latest work-failure marker reached attempt=2/u,
  ],
]) {
  test(`a labeled issue is not built while it ${name}, and the log says why`, async () => {
    const run = await queue(labeled(overrides), BY_LABEL_EVENT);
    assert.deepEqual(numbersOf(run), []);
    assert.match(run.messages.join("\n"), reason);
  });
}

const workPull = (issue) => ({
  number: 40,
  body: `Fixes #${issue}`,
  head: { ref: `automation/issue-${issue}`, repo: { full_name: "acme/demo" } },
  user: { login: LANES.login, type: LANES.__typename },
});

test("a labeled issue with an open pull request is not built, and the log says why", async () => {
  const run = await queue(labeled(), BY_LABEL_EVENT, { pulls: [workPull(7)] });
  const { selected, log } = await allocate(run);
  assert.equal(selected, "");
  assert.match(log, /#7: active-open-pr/u);
});

test("run:implement names the open pull request that GitHub links to the issue, also by hand", async () => {
  const pulls = [{ ...workPull(3), linked: [["acme/demo", 7]] }];
  for (const byHand of ["false", "true"]) {
    const env = { ...BY_LABEL_EVENT, IS_MANUAL_DISPATCH: byHand };
    const run = await queue(labeled(), env, { pulls });
    assert.equal((await allocate(run)).selected, "", byHand);
    assert.ok(
      run.messages.includes("No agent starts for #7: the open pull request #40 closes it already."),
    );
  }
});

test("a labeled issue waits at the limit and takes the next free slot", async () => {
  const unlabeled = labeled({ number: 8, labels: [{ name: "priority:critical" }] });
  const options = (pulls) => ({ pulls, others: [unlabeled] });
  const full = await queue(labeled(), { MAX_CONCURRENT: "1" }, options([workPull(3)]));
  const waiting = await allocate(full);
  assert.equal(waiting.selected, "");
  assert.match(waiting.log, /#7: conwip-ceiling-reached/u);
  const free = await queue(labeled(), { MAX_CONCURRENT: "1" }, options([]));
  assert.deepEqual(numbersOf(free), [7]);
  assert.equal((await allocate(free)).selected, "7");
});

test("without an issue number the queue takes the issue that waited, not the closed one", async () => {
  const closed = labeled({ number: 8, state: "CLOSED" });
  const waited = labeled({
    body: "Blocked by #8",
    blockedBy: { nodes: [{ number: 8, state: "CLOSED" }] },
  });
  const run = await queue(waited, {}, { others: [closed] });
  assert.deepEqual(numbersOf(run), [7]);
  assert.equal((await allocate(run)).selected, "7");
});

test("without an issue number nothing is selected when nothing waits", async () => {
  const closed = labeled({ number: 8, state: "CLOSED" });
  const run = await queue(labeled({ labels: [] }), {}, { others: [closed] });
  assert.deepEqual(numbersOf(run), []);
  assert.equal((await allocate(run)).selected, "");
});

test("a manual start with an issue number works without the label", async () => {
  const run = await queue(labeled({ labels: [] }), {
    EXPLICIT_ISSUE: "7",
    IS_MANUAL_DISPATCH: "true",
  });
  assert.equal((await allocate(run)).selected, "7");
});
