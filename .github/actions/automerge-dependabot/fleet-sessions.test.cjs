"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  CI_RULE,
  DEPENDENCY,
  HEAD,
  QUEUE_RULE,
  httpError,
  labels,
  pull,
  run,
  sessionPull,
} = require("./fleet-fixtures.cjs");
const { TRUSTED_ACTORS_PATH } = require("./gate.cjs");
const { HOLD_LABELS } = require("./pull-facts.cjs");

const session = (options = {}) => run({ sessions: true, pulls: [sessionPull()], ...options });
const MERGED = [["mergePullRequest", "PR_7", HEAD]];
const LISTED = [{ filename: ".github/workflows/on-pull-request-review.yml" }];
const labelHistory = (name, hasNextPage = false) => ({
  pageInfo: { hasNextPage },
  nodes: [{ label: { name } }],
});
const removed = (reason) => ({
  __typename: "RemovedFromMergeQueueEvent",
  reason,
});
const OWN_LIST = ".github/merge-paths.json";
const listOf = (...session_) => ({
  [OWN_LIST]: JSON.stringify({ owner: [], session: session_ }),
});
const PUSH = { __typename: "PullRequestCommit" };
const FORCE_PUSH = { __typename: "HeadRefForcePushedEvent" };
const BASE_CHANGED = { nodes: [{ __typename: "BaseRefChangedEvent" }] };
const sibling = (overrides = {}) => ({
  number: 6,
  baseRefName: "main",
  isCrossRepository: false,
  baseChanges: { nodes: [] },
  ...overrides,
});

test("session pull requests are not looked at unless the caller asks", async () => {
  const { counts, mutations, log } = await session({ sessions: false });
  assert.deepEqual(mutations, []);
  assert.deepEqual(counts, { queued: 0, skipped: 0, failed: 0 });
  assert.doesNotMatch(log, /#7/u);
});

test("a proven session pull request merges at its checked commit", async () => {
  const { counts, mutations, posted, outputs } = await session();
  assert.deepEqual(mutations, MERGED);
  assert.deepEqual(posted, []);
  assert.equal(outputs["has-workflow-changes"], "false");
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
});

test("a merge queue gets the checked commit, and auto-merge is never turned on", async () => {
  const { mutations } = await session({ rules: [CI_RULE, QUEUE_RULE] });
  assert.deepEqual(mutations, [["enqueuePullRequest", "PR_7", HEAD]]);
});

test("a session pull request without proof stays open", async () => {
  const { counts, mutations, outputs, log } = await session({
    unproven: "no review run was found",
  });
  assert.deepEqual(mutations, []);
  assert.equal(outputs["writes-contents"], undefined);
  assert.equal(counts.skipped, 1);
  assert.match(log, /#7 left alone: no review run was found/u);
});

test("a pull request without an author is not trusted, even when a listed actor has no id", async () => {
  const { mutations } = await run({
    sessions: true,
    actors: [{ kind: "human" }],
    pulls: [sessionPull(7, { user: null })],
  });
  assert.deepEqual(mutations, []);
});

test("a dry run with session pull requests plans nothing", async () => {
  const { mutations, outputs, log } = await session({ dryRun: true });
  assert.deepEqual(mutations, []);
  assert.deepEqual(outputs, {});
  assert.match(log, /Dry run: would merge #7/u);
});

test("without options, the action reports on Dependabot alone", async () => {
  const { counts, mutations, outputs } = await run({
    pulls: [pull(), sessionPull(8)],
    dryRun: undefined,
    sessions: undefined,
  });
  assert.deepEqual([mutations, outputs], [[], {}]);
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
});

test("a changed workflow file asks for a token that may write workflows", async () => {
  const { mutations, outputs } = await session({
    files: [{ filename: ".github/workflows/ci.yml" }],
  });
  assert.deepEqual(mutations, MERGED);
  assert.equal(outputs["has-workflow-changes"], "true");
});

for (const [label, overrides] of [
  ["an author who is not trusted", { user: { id: 9 } }],
  ["a release", { head: { sha: HEAD, ref: "release/1.0" } }],
  ["a version bump", { head: { sha: HEAD, ref: "version-bump/x" } }],
  ["a standards sync", { head: { sha: HEAD, ref: "chore/standards-sync" } }],
]) {
  test(`a pull request of ${label} is left to its own merge path`, async () => {
    const { counts, mutations } = await session({
      pulls: [sessionPull(7, overrides)],
    });
    assert.deepEqual(mutations, []);
    assert.deepEqual(counts, { queued: 0, skipped: 0, failed: 0 });
  });
}

const holds = [
  ["a draft", { isDraft: true }, /it is a draft/u],
  ...HOLD_LABELS.map((name) => [`the ${name} label`, { labels: labels(name) }, /it carries the /u]),
  [
    "an owner decision whose label was removed",
    { labelEvents: labelHistory("owner-decision") },
    /held for an owner decision/u,
  ],
  [
    "more label events than one page",
    { labelEvents: labelHistory("ready", true) },
    /more labels or label events/u,
  ],
  [
    "more labels than one page",
    { labels: { ...labels("ready"), totalCount: 101 } },
    /more labels or label events/u,
  ],
  ["a changed base branch", { baseChanges: BASE_CHANGED }, /base .* changed/u],
  ["another base branch", { baseRefName: "feat/y" }, /does not target main/u],
  ["a newer commit", { headRefOid: "c".repeat(40) }, /newer commit/u],
  ["a closed pull request", { state: "CLOSED" }, /not open/u],
  [
    "two failed merge queue checks on this commit",
    {
      queueEvents: {
        nodes: [PUSH, removed("failed_checks"), removed("checks_timed_out")],
      },
    },
    /removed this commit 2 times/u,
  ],
];
for (const [label, state, expected] of holds) {
  test(`${label} holds a proven pull request`, async () => {
    const { counts, mutations, log } = await session({ states: [state] });
    assert.deepEqual(mutations, []);
    assert.equal(counts.skipped, 1);
    assert.match(log, expected);
  });

  test(`${label} that appears after the decision stops the merge`, async () => {
    const { counts, mutations, outputs, log } = await session({
      beforeMerge: (options) => {
        options.states = [state];
      },
    });
    assert.equal(outputs["writes-contents"], "true");
    assert.deepEqual(mutations, []);
    assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
    assert.match(log, /left alone after all/u);
  });
}

for (const [label, nodes] of [
  ["one failed check", [PUSH, removed("failed_checks")]],
  ["a push after two failed checks", [removed("failed_checks"), removed("failed_checks"), PUSH]],
  [
    "a forced push after two failed checks",
    [removed("failed_checks"), removed("failed_checks"), FORCE_PUSH],
  ],
  ["removals that were no failed check", [PUSH, removed("manual"), removed("merge_conflict")]],
]) {
  test(`${label} does not stop the merge`, async () => {
    const { mutations } = await session({
      states: [{ queueEvents: { nodes } }],
    });
    assert.deepEqual(mutations, MERGED);
  });
}

for (const [label, sameBranch, merges] of [
  ["had another base", [sibling({ baseRefName: "feat/y" })], false],
  ["changed its base", [sibling({ baseChanges: BASE_CHANGED })], false],
  ["targeted the same base", [sibling()], true],
  ["came from a fork", [sibling({ baseRefName: "feat/y", isCrossRepository: true })], true],
]) {
  test(`an earlier pull request of the same branch name that ${label} ${merges ? "does not matter" : "holds this one"}`, async () => {
    const { mutations } = await session({ sameBranch });
    assert.deepEqual(mutations, merges ? MERGED : []);
  });
}

for (const dependabot of [false, true]) {
  test(`auto-merge that a person turned on stays on (${dependabot ? "Dependabot" : "session"})`, async () => {
    const auto_merge = { enabled_by: { login: "someone", type: "User" } };
    const pulls = [(dependabot ? pull : sessionPull)(7, { auto_merge })];
    const { counts, mutations } = await session({
      rules: [CI_RULE, QUEUE_RULE],
      pulls,
    });
    assert.deepEqual(mutations, []);
    assert.equal(counts.skipped, 1);
  });
}

test("a listed path gets one comment that names it, and no merge or label", async () => {
  const first = await session({ files: LISTED });
  assert.deepEqual(first.mutations, []);
  assert.equal(first.outputs["writes-contents"], "false");
  assert.equal(first.posted.length, 1);
  const [number, body] = first.posted[0];
  assert.equal(number, 7);
  assert.match(body, /`\.github\/workflows\/on-pull-request-review\.yml`/u);
  const comment = (login) => ({ user: { login }, body });
  const again = await session({
    files: LISTED,
    comments: [comment("melodic-standards-sync[bot]")],
  });
  assert.deepEqual(again.posted, []);
  const imitated = await session({ files: LISTED, comments: [comment("someone")] });
  assert.equal(imitated.posted.length, 1);
  const dry = await session({ files: LISTED, dryRun: true });
  assert.deepEqual([dry.posted, dry.outputs], [[], {}]);
});

test("a listed path holds a Dependabot update too", async () => {
  const { mutations, posted } = await run({
    files: LISTED,
  });
  assert.deepEqual(mutations, []);
  assert.equal(posted.length, 1);
});

test("the paths of the decided commit count, not those of the branch at that moment", async () => {
  const { mutations, posted } = await session({
    files: LISTED,
    branchFiles: [{ filename: "src/index.js" }],
  });
  assert.deepEqual(mutations, []);
  assert.equal(posted.length, 1);
});

test("a file list that GitHub cut short holds the pull request", async () => {
  const short = await session({ states: [{ changedFiles: 3001 }] });
  assert.deepEqual(short.mutations, []);
  const files = Array.from({ length: 300 }, (_, index) => ({
    filename: `src/${index}.js`,
  }));
  assert.deepEqual((await session({ files })).mutations, []);
  assert.deepEqual((await session({ files: files.slice(1) })).mutations, MERGED);
});

test("a review that no longer passes after the decision stops the merge", async () => {
  const { counts, mutations, log } = await session({
    beforeMerge: (options) => {
      options.unproven = "a newer review failed";
    },
  });
  assert.deepEqual(mutations, []);
  assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
  assert.match(log, /#7 left alone after all: a newer review failed/u);
});

test("a hold that appears during the last check of the review stops the merge", async () => {
  const { mutations } = await session({
    beforeMerge: (options) => {
      options.states = [{}, { isDraft: true }];
    },
  });
  assert.deepEqual(mutations, []);
});

test("a path that is listed after the decision stops the merge", async () => {
  const { mutations } = await session({
    repository: { visibility: "private" },
    contents: listOf(),
    beforeMerge: (options) => {
      options.contents[OWN_LIST] = listOf("src/**")[OWN_LIST];
    },
  });
  assert.deepEqual(mutations, []);
});

test("every merge hold label of automation-core holds here", async () => {
  const { MERGE_HOLD_LABELS } = await import("#automation-core/work-tracking");
  for (const name of MERGE_HOLD_LABELS) assert.ok(HOLD_LABELS.includes(name));
});

test("the trusted people are read from the list that the trigger check reads", async () => {
  const { STANDARDS_LIST_PATH } = await import("../check-trusted-trigger/trusted-actors.mjs");
  assert.equal(TRUSTED_ACTORS_PATH, STANDARDS_LIST_PATH);
});

const SECRET = /4711|setup-dotnet|secret|build: bump|x\/y|feat\/|src\/|#\d/u;
for (const repository of [{ visibility: "private" }, { visibility: "internal" }, {}]) {
  for (const [label, options] of [
    ["a merge", {}],
    ["a dry run", { dryRun: true }],
    ["a missing proof", { unproven: `no run for #4711 on feat/x` }],
    ["a listed path", { contents: listOf("src/**") }],
    ["no path list", { contents: {} }],
    ["a hold", { states: [{ labels: labels("needs-human") }] }],
    [
      "a hold after the decision",
      {
        beforeMerge: (options) => {
          options.states = [{ isDraft: true }];
        },
      },
    ],
    ["a merge state that blocks", { states: [{ mergeStateStatus: "BLOCKED" }] }],
    ["an earlier base branch", { sameBranch: [sibling({ number: 4711, baseRefName: "feat/y" })] }],
    ["a Dependabot gate refusal", { pulls: [pull(4711, { title: "build: bump other" })] }],
    ["a failed read", { errors: { compare: httpError(500, DEPENDENCY) } }],
    ["a failed merge", { errors: { mergePullRequest: httpError(403, "#4711 feat/x") } }],
    [
      "a failed comment",
      {
        contents: listOf("src/**"),
        errors: { createComment: httpError(403, "#4711") },
      },
    ],
    [
      "an auto-merge that has to go",
      {
        pulls: [
          pull(4711, {
            title: "build: bump other",
            auto_merge: { enabled_by: { login: "x[bot]", type: "Bot" } },
          }),
        ],
      },
    ],
    [
      "no policy",
      {
        contents: {
          "docs/conventions/source-control.yaml": "standards_repository: x/y\n",
        },
      },
    ],
  ]) {
    test(`with visibility=${repository.visibility}, ${label} prints only counts`, async () => {
      const { log, requestLog, outputs } = await session({
        repository,
        pulls: [sessionPull(4711)],
        contents: listOf(),
        ...options,
      });
      assert.doesNotMatch(log, SECRET);
      assert.doesNotMatch(JSON.stringify(outputs), SECRET);
      assert.deepEqual(requestLog, []);
      assert.match(log, /summary: \| melodic-software\/target \| \d+ \| \d+ \| \d+ \|/u);
    });
  }
}

test("a repository that is not public merges only with its own path list", async () => {
  const repository = { visibility: "private" };
  const merged = await session({ repository, contents: listOf() });
  assert.deepEqual(merged.mutations, MERGED);
  for (const text of [undefined, "{", "[]", '{"owner":[]}', "null"]) {
    const { mutations } = await session({
      repository,
      contents: { [OWN_LIST]: text },
    });
    assert.deepEqual(mutations, [], String(text));
  }
});
