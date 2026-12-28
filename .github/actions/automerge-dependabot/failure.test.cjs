"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { GATE_REASONS } = require("./constants.cjs");
const {
  REPOSITORY,
  commitMessage,
  commitWith,
  fakeCore,
  pull,
  run,
} = require("./fleet-fixtures.cjs");

const GATE = "./gate.cjs";
const QUEUE = "./queue.cjs";
const FLEET = "./fleet.cjs";
const PATHS = "./merge-paths.cjs";
const gate = require(GATE);
const queue = require(QUEUE);
const { runOperation } = require(FLEET);
const DETAIL = "  policy refused this update  ";
const STANDARDS = JSON.stringify({
  conventions: { standardsRepository: "melodic-software/standards" },
});
const WORKSPACE = makeTemporaryDirectory("failure-");
fs.writeFileSync(path.join(WORKSPACE, gate.AUTOMATION_CONFIG_PATH), STANDARDS);
const PUBLISHER = "actions/*";
const policy = JSON.stringify({
  autoMerge: { publishers: { [PUBLISHER]: { tier: "auto" } }, ecosystems: ["github-actions"] },
});
const commit = commitWith(commitMessage("6.0.0", "6.1.0", "minor"));
const pr = pull(7, { state: "open" });
const SKIPPED = { queued: 0, skipped: 1, failed: 0 };

function isolated(file, imports = {}) {
  const filename = require.resolve(file);
  const scope = { module: {}, __dirname, require: (id) => imports[id] ?? require(id) };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), scope, { filename });
  return scope;
}

function scenario() {
  const { core, lines } = fakeCore();
  const writes = [];
  const app = { graphql: async (query) => writes.push(query) };
  const pulls = {
    get: async () => ({ data: pr }),
    list: async () => [pr],
    listCommits: async () => [commit],
    merge: async () => writes.push("merge"),
  };
  const github = {
    graphql: async (query) =>
      query.startsWith("query")
        ? { repository: { pullRequest: { mergeQueue: null, isInMergeQueue: false } } }
        : app.graphql(query),
    rest: {
      pulls,
      repos: { getContent: async () => ({ data: STANDARDS }) },
      checks: { listForRef: async () => [{ id: 1, status: "completed", conclusion: "success" }] },
    },
    paginate: (route) => route(),
  };
  const context = { repo: { owner: "example", repo: "demo" }, payload: { pull_request: pr } };
  const env = {
    GITHUB_WORKSPACE: WORKSPACE,
    PR_NUMBER: String(pr.number),
    SENDER_ID: String(gate.DEPENDABOT_ID),
    METADATA_OUTCOME: "success",
    UPDATED_DEPENDENCIES_JSON: JSON.stringify(
      gate.parseCommitMetadata(commit.commit.message, pr.head.ref),
    ),
    PUBLISHER_ALLOWLIST: JSON.stringify([PUBLISHER]),
    REVIEW_ONLY_DEPENDENCIES: "[]",
  };
  return {
    app,
    github,
    context,
    core,
    env,
    readStandards: () => ({ text: policy }),
    writes,
    lines,
  };
}

function checkRefusal({ writes, lines }, expected, prefix) {
  assert.deepEqual(writes, []);
  assert.equal(lines[0], `notice: ${prefix}: ${expected}.`);
}

const EVENT_NOTICE = "Auto-merge not armed";
const QUEUE_NOTICE = `#${pr.number} left alone`;
const AUTHORS = "parseVerdictAuthorsInput";
const NAMED = "standardsNamed";
const POLICY = "policy read";
const PATH_RULES = "path rule lookup";
const CHANGES = "changed file read";
const VERDICT = "refusal verdict";

function fleetWithFailure(t, source, failure) {
  const failed = () => ({ failure });
  const imports =
    source === PATH_RULES ? { [PATHS]: { ...require(PATHS), readPathRules: failed } } : {};
  const scope = isolated(FLEET, imports);
  if (source === CHANGES) t.mock.method(scope, "readChanges", failed);
  if (source === VERDICT)
    t.mock.method(scope, "judgePull", () => ({ reason: failure, refused: true }));
  return (options) =>
    scope.module.exports.runOperation({
      ...options,
      readStandards: source === POLICY ? failed : options.readStandards,
    });
}

for (const failure of ["", null, undefined, DETAIL]) {
  const label = JSON.stringify(failure);
  const failed = () => ({ failure });
  const expected = failure === DETAIL ? DETAIL : GATE_REASONS.NO_FAILURE_REASON;

  for (const entry of ["runEvent", "runReviewEvent"]) {
    test(`${entry} refuses a base policy failure of ${label}`, async () => {
      const options = scenario();
      await gate[entry]({ ...options, readStandards: failed });
      checkRefusal(options, expected, EVENT_NOTICE);
    });
  }

  for (const producer of [NAMED, "resolvePolicyInputs", AUTHORS, "readAllowlist"]) {
    test(`runEvent refuses a ${producer} failure of ${label}`, async (t) => {
      const scope = isolated(GATE);
      t.mock.method(scope, producer, failed);
      const options = scenario();
      await scope.module.exports.runEvent(options);
      checkRefusal(options, expected, EVENT_NOTICE);
    });
  }

  test(`resolveVerdictAuthors reports a failure of ${label}`, (t) => {
    const scope = isolated(GATE);
    t.mock.method(scope, AUTHORS, failed);
    assert.throws(() => scope.module.exports.resolveVerdictAuthors(), { message: expected });
  });

  test(`the queue refuses a policy failure of ${label}`, async () => {
    const options = scenario();
    const counts = await queue.runQueue({ ...options, readStandards: failed });
    checkRefusal(options, expected, QUEUE_NOTICE);
    assert.deepEqual(counts, SKIPPED);
  });

  test(`the queue refuses a ${NAMED} failure of ${label}`, async () => {
    const scope = isolated(QUEUE, { [GATE]: { ...gate, [NAMED]: failed } });
    const options = scenario();
    await scope.module.exports.runQueue(options);
    checkRefusal(options, expected, QUEUE_NOTICE);
  });

  test(`fleet reports a repository list failure of ${label}`, async (t) => {
    const scope = isolated(FLEET);
    t.mock.method(scope, "parseRepositories", failed);
    const errors = [];
    const core = { setFailed: (message) => errors.push(message), setOutput: assert.fail };
    await scope.module.exports.runOperation({ core, env: { OPERATION: "list" } });
    assert.ok(errors[0]);
    assert.deepEqual(errors, [expected]);
  });

  for (const source of [POLICY, PATH_RULES, CHANGES, VERDICT]) {
    test(`fleet skips during planning when the ${source} gives ${label}`, async (t) => {
      const { counts, mutations, log } = await run({}, fleetWithFailure(t, source, failure));
      assert.deepEqual(mutations, []);
      assert.deepEqual(counts, SKIPPED);
      assert.ok(log.includes(`${QUEUE_NOTICE}: ${expected}.`), log);
      if (source === POLICY || source === PATH_RULES)
        assert.ok(log.includes(`${REPOSITORY}: no pull request can merge: ${expected}.`), log);
    });

    test(`fleet skips the planned merge when the ${source} gives ${label}`, async (t) => {
      const recheck = fleetWithFailure(t, source, failure);
      const { counts, mutations, log } = await run({}, (options) =>
        options.env.OPERATION === "evaluate" ? runOperation(options) : recheck(options),
      );
      assert.deepEqual(mutations, []);
      assert.deepEqual({ ...counts }, SKIPPED);
      assert.ok(log.includes(`#${pr.number} left alone after all: ${expected}.`), log);
    });
  }
}
