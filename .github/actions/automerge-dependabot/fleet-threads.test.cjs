"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  HEAD,
  WORKFLOW_FILE,
  httpError,
  labels,
  pull,
  run,
  sessionPull,
} = require("./fleet-fixtures.cjs");

const CODEX = { __typename: "Bot", login: "chatgpt-codex-connector" };
const PERSON = { __typename: "User", login: "someone" };
const thread = (id, { authors = [CODEX], ...overrides } = {}) => ({
  id,
  isResolved: false,
  isOutdated: true,
  comments: { totalCount: authors.length, nodes: authors.map((author) => ({ author })) },
  ...overrides,
});
const blocked = (threads, overrides = {}) => ({
  mergeStateStatus: "BLOCKED",
  reviewThreads: { nodes: threads },
  ...overrides,
});
const session = (options = {}) =>
  run({ sessions: true, pulls: [sessionPull()], states: [blocked([thread("T1")])], ...options });
const closed = (...ids) => ids.map((id) => ["resolveReviewThread", id, undefined]);
const checkRun = (id, conclusion, name = "CI Status") => ({ id, name, conclusion, app: { id: 1 } });

test("an outdated thread of a bot is closed with a token that may write contents", async () => {
  const { counts, mutations, outputs, log } = await session();
  assert.deepEqual(mutations, closed("T1"));
  assert.equal(outputs["writes-contents"], "true");
  assert.equal(outputs["has-workflow-changes"], "false");
  assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
  assert.match(log, /Closed 1 outdated bot thread\(s\) of #7/u);
});

test("the next run merges a pull request whose threads were closed", async () => {
  const { mutations } = await session({ states: [{ mergeStateStatus: "CLEAN" }] });
  assert.deepEqual(mutations, [["mergePullRequest", "PR_7", HEAD]]);
});

test("a Dependabot update that only waits for threads gets them closed too", async () => {
  const { mutations } = await session({ pulls: [pull()], files: [WORKFLOW_FILE] });
  assert.deepEqual(mutations, closed("T1"));
});

for (const [label, left] of [
  ["a reply of a person", thread("T2", { authors: [CODEX, PERSON] })],
  ["only a comment of a person", thread("T2", { authors: [PERSON] })],
  [
    "a person who took the name of a bot",
    thread("T2", { authors: [{ ...CODEX, __typename: "User" }] }),
  ],
  ["a comment of a deleted account", thread("T2", { authors: [CODEX, null] })],
  [
    "more comments than one page",
    thread("T2", { comments: { totalCount: 101, nodes: [{ author: CODEX }] } }),
  ],
  ["a current finding", thread("T2", { isOutdated: false })],
  ["an earlier close", thread("T2", { isResolved: true })],
]) {
  test(`a thread with ${label} is left as it is`, async () => {
    const alone = await session({ states: [blocked([left])] });
    assert.deepEqual([alone.mutations, alone.outputs], [[], {}]);
    const { mutations } = await session({ states: [blocked([thread("T1"), left])] });
    assert.deepEqual(mutations, closed("T1"));
  });
}

test("a dry run reports the threads and closes none", async () => {
  const { counts, mutations, outputs, log } = await session({ dryRun: true });
  assert.deepEqual([mutations, outputs], [[], {}]);
  assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
  assert.match(log, /Dry run: would close 1 outdated bot thread\(s\) of #7/u);
});

test("a refused close is reported and the other pull requests go on", async () => {
  const { counts, mutations, log } = await session({
    pulls: [sessionPull(7), sessionPull(8)],
    errors: { resolveReviewThread: [httpError(403)] },
  });
  assert.deepEqual(mutations, closed("T1"));
  assert.equal(counts.failed, 1);
  assert.match(log, /warning: #7: .*HTTP 403/u);
  assert.match(log, /Closed 1 outdated bot thread\(s\) of #8/u);
});

const others = [
  [
    "the needs-human label",
    { states: [blocked([thread("T1")], { labels: labels("needs-human") })] },
  ],
  ["a newer commit", { states: [blocked([thread("T1")], { headRefOid: "c".repeat(40) })] }],
  ["a merge conflict", { states: [blocked([thread("T1")], { mergeStateStatus: "DIRTY" })] }],
  [
    "a missing approval",
    { states: [blocked([thread("T1")], { reviewDecision: "REVIEW_REQUIRED" })] },
  ],
  [
    "requested changes",
    { states: [blocked([thread("T1")], { reviewDecision: "CHANGES_REQUESTED" })] },
  ],
  ["no review of this commit", { unproven: "no review run was found" }],
  [
    "a path that the job never merges",
    { files: [{ filename: ".github/workflows/on-pull-request-review.yml" }] },
  ],
  [
    "auto-merge of a person",
    { pulls: [sessionPull(7, { auto_merge: { enabled_by: { login: "someone", type: "User" } } })] },
  ],
  ["a failed check", { checkRuns: [checkRun(1, "success"), checkRun(2, "failure", "lint")] }],
  ["a running check", { checkRuns: [checkRun(1, "success"), checkRun(2, null, "lint")] }],
  ["no CI Status", { checkRuns: [checkRun(1, "success", "lint")] }],
  ["a check that failed again", { checkRuns: [checkRun(2, "failure"), checkRun(1, "success")] }],
  ["a failed commit status", { commitStatus: { total_count: 1, state: "failure" } }],
  ["checks that cannot be read", { errors: { checkRuns: httpError(403) } }],
];
for (const [label, options] of others) {
  test(`${label} keeps every thread open`, async () => {
    const { counts, mutations } = await session(options);
    assert.deepEqual(mutations, []);
    assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
  });

  test(`${label} that appears after the decision keeps every thread open`, async () => {
    const { mutations, outputs } = await session({
      beforeMerge: (current) => Object.assign(current, options),
    });
    assert.equal(outputs["writes-contents"], "true");
    assert.deepEqual(mutations, []);
  });
}

test("a reply during the last check keeps its thread open", async () => {
  const { mutations } = await session({
    beforeMerge: (options) => {
      options.states = [
        blocked([thread("T1")]),
        blocked([thread("T1", { authors: [CODEX, PERSON] })]),
      ];
    },
  });
  assert.deepEqual(mutations, []);
});

test("a check that passed when it ran again does not hold the threads", async () => {
  const { mutations } = await session({
    checkRuns: [checkRun(1, "failure"), checkRun(2, "success"), checkRun(3, "skipped", "lint")],
    commitStatus: { total_count: 1, state: "success" },
  });
  assert.deepEqual(mutations, closed("T1"));
});
