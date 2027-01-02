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
const LANES_BOT = { __typename: "Bot", login: "melodic-automation-lanes" };
const comment = (overrides = {}) => ({
  author: CODEX,
  body: "![P2 Badge](https://example.test/P2) Check the null case",
  lastEditedAt: null,
  editor: null,
  userContentEdits: { totalCount: 0, nodes: [] },
  ...overrides,
});
const editedBy = (...editors) => ({
  lastEditedAt: "2026-12-10T02:00:00Z",
  editor: editors[0],
  userContentEdits: { totalCount: editors.length, nodes: editors.map((editor) => ({ editor })) },
});
const commentsOf = (...nodes) => ({ totalCount: nodes.length, nodes });
const thread = (id, { authors = [CODEX], ...overrides } = {}) => ({
  id,
  isResolved: false,
  isOutdated: true,
  resolvedBy: null,
  comments: commentsOf(...authors.map((author) => comment({ author }))),
  ...overrides,
});
const commented = (...overrides) =>
  thread("T2", { comments: commentsOf(...overrides.map((each) => comment(each))) });
const blocked = (threads, overrides = {}) => ({
  mergeStateStatus: "BLOCKED",
  reviewThreads: { nodes: threads },
  ...overrides,
});
const session = (options = {}) =>
  run({ sessions: true, pulls: [sessionPull()], states: [blocked([thread("T1")])], ...options });
const closed = (...ids) => ids.map((id) => ["resolveReviewThread", id, undefined]);
const unreadable = (count) =>
  new RegExp(
    `^warning: Outdated bot threads of ${count} pull request\\(s\\) stay open: the checks of their commits cannot be read\\.$`,
    "mu",
  );
const checkRun = (id, conclusion, name = "CI Status", suite = 1) => ({
  id,
  name,
  conclusion,
  check_suite: { id: suite },
});
const workflowRun = (suite, workflow, event = "pull_request") => ({
  check_suite_id: suite,
  workflow_id: workflow,
  event,
});
const rated = (rating) => `![${rating} Badge](https://example.test/${rating}) Check the null case`;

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

test("a Dependabot update that may merge without a review keeps its threads until one passes", async () => {
  const unproven = "no review run was found";
  const update = { pulls: [pull()], files: [WORKFLOW_FILE], unproven };
  const merged = await session({ ...update, states: [{ mergeStateStatus: "CLEAN" }] });
  assert.deepEqual(merged.mutations, [["mergePullRequest", "PR_7", HEAD]]);
  const { mutations } = await session(update);
  assert.deepEqual(mutations, []);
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
    thread("T2", { comments: { totalCount: 101, nodes: [comment()] } }),
  ],
  ["a finding rated P0", commented({ body: rated("P0") })],
  ["a finding rated P1", commented({ body: rated("P1") })],
  ["a finding rated important", commented({ body: "**Important:** the token is logged" })],
  [
    "a suggestion that is also rated important",
    commented({ body: "**Suggestion:** hide the token\n\nSeverity: important" }),
  ],
  ["a reply that rates it P1", commented({}, { body: rated("P1") })],
  ["a reply that calls it a blocker", commented({}, { body: "This is a blocker." })],
  ["a finding without a rating", commented({ body: "The token is logged" })],
  ["a comment that somebody else edited", commented(editedBy(PERSON))],
  ["an earlier edit by somebody else", commented(editedBy(CODEX, PERSON, CODEX))],
  [
    "an edit history that is cut off",
    commented({
      ...editedBy(CODEX),
      userContentEdits: { totalCount: 21, nodes: [{ editor: CODEX }] },
    }),
  ],
  ["a comment of our own bot", thread("T2", { authors: [CODEX, LANES_BOT] })],
  ["a close that was undone", thread("T2", { resolvedBy: { login: "someone" } })],
  ["no word on an earlier close", thread("T2", { resolvedBy: undefined })],
  ...["body", "lastEditedAt", "editor", "userContentEdits"].map((fact) => [
    `a comment without its ${fact}`,
    commented({}, { [fact]: undefined }),
  ]),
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

test("a thread that only its bot edited is closed", async () => {
  const { mutations } = await session({ states: [blocked([commented(editedBy(CODEX, CODEX))])] });
  assert.deepEqual(mutations, closed("T2"));
});

for (const body of [rated("P2"), rated("P3"), "**Suggestion:** hide the token"]) {
  test(`a finding of low rating is closed: ${body}`, async () => {
    const { mutations } = await session({ states: [blocked([commented({ body })])] });
    assert.deepEqual(mutations, closed("T2"));
  });
}

test("the log of a public repository names each thread that was closed and no other", async () => {
  const { log } = await session({
    states: [blocked([thread("T1"), thread("T2"), thread("T3", { isOutdated: false })])],
    errors: { resolveReviewThread: [undefined, httpError(403)] },
  });
  assert.match(log, /Closed review thread T1 of #7\./u);
  assert.doesNotMatch(log, /T2|T3/u);
});

for (const visibility of ["private", "internal"]) {
  const hidden = {
    repository: { visibility },
    contents: { ".github/merge-paths.json": '{"owner":[],"session":[]}' },
  };

  test(`the log of a repository that is ${visibility} names no thread`, async () => {
    const { mutations, log } = await session(hidden);
    assert.deepEqual(mutations, closed("T1"));
    assert.doesNotMatch(log, /T1|#\d/u);
  });

  test(`the log of a repository that is ${visibility} does not say why a planned close was dropped`, async () => {
    const { mutations, outputs, log } = await session({
      ...hidden,
      beforeMerge: (options) => {
        options.states = [blocked([thread("T1")], { labels: labels("needs-human") })];
      },
    });
    assert.equal(outputs["writes-contents"], "true");
    assert.deepEqual(mutations, []);
    assert.doesNotMatch(log, /T1|#\d|left alone after all|needs-human/u);
  });

  test(`the log of a repository that is ${visibility} counts the commits whose checks it cannot read`, async () => {
    for (const status of [403, 404]) {
      const { mutations, log } = await session({
        ...hidden,
        pulls: [sessionPull(7), sessionPull(8)],
        errors: { checkRuns: httpError(status) },
      });
      assert.deepEqual(mutations, []);
      assert.match(log, unreadable(2));
      assert.doesNotMatch(log, /T1|#\d|feat\/|secret/u);
    }
  });
}

for (const fact of ["commitStatus", "workflowRuns"]) {
  test(`a refused read of ${fact} gives the same warning`, async () => {
    const { mutations, log } = await session({ errors: { [fact]: httpError(403) } });
    assert.deepEqual(mutations, []);
    assert.match(log, unreadable(1));
  });
}

test("checks that become unreadable after the decision give one warning", async () => {
  const { mutations, log } = await session({
    beforeMerge: (options) => {
      options.errors = { checkRuns: httpError(403) };
    },
  });
  assert.deepEqual(mutations, []);
  assert.equal(log.match(new RegExp(unreadable(1), "gmu"))?.length, 1);
});

test("checks that can be read give no such warning", async () => {
  for (const conclusion of ["success", "failure"]) {
    const { log } = await session({ checkRuns: [checkRun(1, conclusion)] });
    assert.doesNotMatch(log, /cannot be read/u);
  }
});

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

const CI_PASSED = checkRun(9, "success");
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
  [
    "a failed check that another workflow passed under the same name",
    {
      checkRuns: [checkRun(1, "failure", "lint", 1), checkRun(2, "success", "lint", 2), CI_PASSED],
      workflowRuns: [workflowRun(1, 11), workflowRun(2, 12)],
    },
  ],
  [
    "a failed check of a push that its workflow passed for the pull request",
    {
      checkRuns: [checkRun(1, "failure", "lint", 1), checkRun(2, "success", "lint", 2), CI_PASSED],
      workflowRuns: [workflowRun(1, 11, "push"), workflowRun(2, 11, "pull_request")],
    },
  ],
  [
    "a failed check that another app passed under the same name",
    {
      checkRuns: [checkRun(1, "failure", "lint", 1), checkRun(2, "success", "lint", 2), CI_PASSED],
    },
  ],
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

for (const [label, current, reason] of [
  [
    "a new label",
    { states: [blocked([thread("T1")], { labels: labels("needs-human") })] },
    "it carries the needs-human label",
  ],
  [
    "a newer commit",
    { states: [blocked([thread("T1")], { headRefOid: "c".repeat(40) })] },
    "it has a newer commit",
  ],
  [
    "a failed check",
    { checkRuns: [checkRun(1, "success"), checkRun(2, "failure", "lint")] },
    "its merge state is BLOCKED and not every check of its commit has passed",
  ],
  [
    "a pull request that can merge",
    { states: [{ reviewThreads: { nodes: [thread("T1")] } }] },
    "its threads no longer hold it",
  ],
]) {
  test(`a planned close dropped for ${label} logs the reason and reads nothing more`, async () => {
    const { counts, mutations, log } = await session({
      beforeMerge: (options) =>
        Object.assign(options, current, { errors: { state: [undefined, httpError(500)] } }),
    });
    assert.deepEqual(mutations, []);
    assert.equal(counts.failed, 0);
    assert.ok(log.includes(`notice: #7 left alone after all: ${reason}.`), log);
    assert.doesNotMatch(log, /Closed 0/u);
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

test("a check that passed in a new run of its workflow does not hold the threads", async () => {
  for (const replaced of ["failure", "cancelled"]) {
    const { mutations } = await session({
      checkRuns: [checkRun(1, replaced, "CI Status", 1), checkRun(2, "success", "CI Status", 2)],
      workflowRuns: [workflowRun(1, 11), workflowRun(2, 11)],
    });
    assert.deepEqual(mutations, closed("T1"));
  }
});

test("a check that passed in a new run for the same event does not hold the threads", async () => {
  const { mutations } = await session({
    checkRuns: [
      checkRun(1, "failure", "lint", 1),
      checkRun(2, "success", "lint", 2),
      checkRun(3, "success", "lint", 3),
      CI_PASSED,
    ],
    workflowRuns: [
      workflowRun(1, 11, "push"),
      workflowRun(2, 11, "pull_request"),
      workflowRun(3, 11, "push"),
    ],
  });
  assert.deepEqual(mutations, closed("T1"));
});
