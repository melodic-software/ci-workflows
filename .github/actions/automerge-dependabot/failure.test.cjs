"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

const { GATE_REASONS } = require("./constants.cjs");
const { REPOSITORY, commitMessage, commitWith, pull, run } = require("./fleet-fixtures.cjs");

const GATE = "./gate.cjs";
const FLEET = "./fleet.cjs";
const PATHS = "./merge-paths.cjs";
const gate = require(GATE);
const { runOperation } = require(FLEET);
const DETAIL = "  policy refused this update  ";
const STANDARDS = JSON.stringify({
  conventions: { standardsRepository: "melodic-software/standards" },
});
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

const scenario = () => ({
  github: {
    rest: { pulls: {}, repos: { getContent: async () => ({ data: STANDARDS }) } },
  },
  context: { repo: { owner: "example", repo: "demo" } },
  pr,
  env: { PUBLISHER_ALLOWLIST: JSON.stringify([PUBLISHER]), REVIEW_ONLY_DEPENDENCIES: "[]" },
  readStandards: () => ({ text: policy }),
  updates: gate.parseCommitMetadata(commit.commit.message, pr.head.ref),
  listCommits: async () => [commit],
});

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

  test(`the gate refuses a base policy failure of ${label}`, async () => {
    assert.equal(await gate.gateAtBase({ ...scenario(), readStandards: failed }), expected);
  });

  for (const producer of [NAMED, "resolvePolicyInputs", AUTHORS, "readAllowlist"]) {
    test(`the gate refuses a ${producer} failure of ${label}`, async (t) => {
      const scope = isolated(GATE);
      t.mock.method(scope, producer, failed);
      assert.equal(await scope.module.exports.gateAtBase(scenario()), expected);
    });
  }

  test(`resolveVerdictAuthors reports a failure of ${label}`, (t) => {
    const scope = isolated(GATE);
    t.mock.method(scope, AUTHORS, failed);
    assert.throws(() => scope.module.exports.resolveVerdictAuthors(), { message: expected });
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
