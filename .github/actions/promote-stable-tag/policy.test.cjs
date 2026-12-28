"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  DECISION,
  ISSUE_STATE,
  JOB_RESULT,
  PROMOTION_JOB,
  SANDBOX_JOB,
  TAG_RELATION,
  TRIGGER_JOB,
  assertCommitSha,
  coversFailures,
  decidePromotion,
  mergeFailures,
  parseNeeds,
  planIssue,
} = require("./policy.cjs");

const { success, failure, cancelled, skipped } = JOB_RESULT;
const CLEARED = {
  result: success,
  outputs: { "trigger-trusted": "true", proceed: "true", reason: "ok" },
};
const parse = (jobs) => parseNeeds(JSON.stringify({ [TRIGGER_JOB]: CLEARED, ...jobs }));

test("only a canary whose every job succeeded passes", () => {
  assert.equal(parse({ a: { result: success }, b: { result: success } }).canaryPassed, true);
  for (const result of [failure, cancelled, skipped]) {
    const parsed = parse({ a: { result: success }, b: { result } });
    assert.equal(parsed.canaryPassed, false, result);
    assert.deepEqual(parsed.failedJobs, [{ job: "b", result }]);
  }
});

test("a trigger job that succeeded without clearing the run fails the canary", () => {
  const { outputs } = CLEARED;
  for (const [rejected, verdict] of [
    [
      { "trigger-trusted": "false", proceed: "false", reason: "untrusted-rerunner" },
      { triggerTrusted: "false", proceed: "false", reason: "untrusted-rerunner" },
    ],
    [
      { ...outputs, proceed: "false", reason: "automation-lanes-disabled" },
      { triggerTrusted: "true", proceed: "false", reason: "automation-lanes-disabled" },
    ],
    [
      { ...outputs, "trigger-trusted": "" },
      { triggerTrusted: "missing", proceed: "true", reason: "ok" },
    ],
    [
      { "trigger-trusted": "true", proceed: "TRUE", reason: "`<!-- x -->`" },
      { triggerTrusted: "true", proceed: "missing", reason: "missing" },
    ],
    [{}, { triggerTrusted: "missing", proceed: "missing", reason: "missing" }],
    [undefined, { triggerTrusted: "missing", proceed: "missing", reason: "missing" }],
  ]) {
    const parsed = parse({
      a: { result: success },
      [TRIGGER_JOB]: { result: success, outputs: rejected },
    });
    assert.equal(parsed.canaryPassed, false);
    assert.deepEqual(parsed.failedJobs, [{ job: TRIGGER_JOB, result: success, verdict }]);
  }
});

test("needs without the trigger job, or with a failed one, fail the canary", () => {
  const absent = parseNeeds(JSON.stringify({ a: { result: success } }));
  assert.equal(absent.canaryPassed, false);
  assert.deepEqual(absent.failedJobs, [{ job: TRIGGER_JOB, result: "missing" }]);
  const failed = parse({ [TRIGGER_JOB]: { ...CLEARED, result: failure } });
  assert.equal(failed.canaryPassed, false);
  assert.deepEqual(failed.failedJobs, [{ job: TRIGGER_JOB, result: failure }]);
});

test("the sandbox commit is read from its job, and only as a full SHA", () => {
  const sandbox = (sha) => parse({ [SANDBOX_JOB]: { result: success, outputs: { sha } } });
  assert.equal(sandbox("a".repeat(40)).sandboxSha, "a".repeat(40));
  for (const sha of [undefined, "", "main"]) assert.equal(sandbox(sha).sandboxSha, null);
  assert.equal(parse({}).sandboxSha, null);
});

test("the promotion job is no canary job", () => {
  const parsed = parse({
    a: { result: success },
    [PROMOTION_JOB]: { result: failure, outputs: {} },
  });
  assert.equal(parsed.canaryPassed, true);
  assert.deepEqual(parsed.failedJobs, [{ job: PROMOTION_JOB, result: failure }]);
  assert.throws(
    () => parseNeeds(JSON.stringify({ [PROMOTION_JOB]: { result: success } })),
    /no canary job/u,
  );
});

test("needs that are empty or malformed are refused", () => {
  assert.throws(() => parseNeeds("{}"), /no canary job/u);
  assert.throws(() => parseNeeds(""), SyntaxError);
  assert.throws(() => parse({ a: { result: "neutral" } }), /unknown result/u);
  assert.throws(() => parse({ "a`](x)": { result: success } }), /not a job id/u);
});

test("a commit is named by its full SHA only", () => {
  assert.equal(assertCommitSha("a".repeat(40), "x"), "a".repeat(40));
  for (const value of [undefined, "", "a".repeat(39), "A".repeat(40), `${"a".repeat(40)}\n`])
    assert.throws(() => assertCommitSha(value, "x"), /x is not a full commit SHA/u);
});

test("the decision for each canary result and tag relation", () => {
  const { absent, ahead, identical, behind, diverged, unknown } = TAG_RELATION;
  const { promote, current, freeze, superseded, refuse } = DECISION;
  const table = [
    [absent, promote, freeze],
    [ahead, promote, freeze],
    [identical, current, freeze],
    [behind, superseded, superseded],
    [diverged, refuse, freeze],
    [unknown, DECISION.unknown, DECISION.unknown],
  ];
  assert.deepEqual(
    new Set(table.map(([relation]) => relation)),
    new Set(Object.values(TAG_RELATION)),
  );
  for (const [tagRelation, whenPassed, whenFailed] of table) {
    const decide = (canaryPassed, onBranch = true) =>
      decidePromotion({ canaryPassed, onBranch, tagRelation });
    assert.equal(decide(true), whenPassed, `${tagRelation}, passed`);
    assert.equal(decide(false), whenFailed, `${tagRelation}, failed`);
    assert.notEqual(decide(true, false), promote, `${tagRelation}, not on the branch`);
  }
  assert.throws(
    () => decidePromotion({ canaryPassed: true, onBranch: true, tagRelation: "" }),
    /unknown tag relation/u,
  );
});

test("the issue opens for any failed job, and may close only when the tag is on the commit", () => {
  const { promote, current, freeze, refuse, superseded, unknown } = DECISION;
  const { open, close, none } = ISSUE_STATE;
  const failed = [{ job: "a", result: failure }];
  for (const [decision, failedJobs, expected] of [
    [current, [], close],
    [promote, [], open],
    [refuse, [], open],
    [refuse, failed, open],
    [freeze, failed, open],
    [current, failed, open],
    [unknown, failed, open],
    [unknown, [], none],
    [superseded, failed, none],
    [superseded, [], none],
  ])
    for (const promoted of [true, false])
      assert.equal(
        planIssue({ decision, failedJobs, promoted }),
        expected,
        `${decision}, ${failedJobs.length} failed, promoted ${promoted}`,
      );
});

const RUN = { runId: 42, runAttempt: 2 };
const OLDER_RUNS = [
  { runId: 41, runAttempt: 9 },
  { runId: 42, runAttempt: 1 },
];
const NEWER_RUNS = [
  { runId: 42, runAttempt: 3 },
  { runId: 43, runAttempt: 1 },
];

test("a newer commit covers a failure, and the failing commit itself only in a newer run", () => {
  const { ahead, identical, behind, diverged, unknown } = TAG_RELATION;
  const covers = (passedRun, ...relations) =>
    coversFailures({
      passedRun,
      recorded: relations.map((relation) => ({ failure: { sha: "x", ...RUN }, relation })),
    });
  for (const newer of NEWER_RUNS) {
    assert.equal(covers(newer, identical), true);
    assert.equal(covers(newer, identical, ahead), true);
    for (const relation of [behind, diverged, unknown]) {
      assert.equal(covers(newer, relation), false, relation);
      assert.equal(covers(newer, ahead, relation), false, relation);
    }
  }
  for (const notNewer of [RUN, ...OLDER_RUNS]) {
    assert.equal(covers(notNewer, identical), false);
    assert.equal(covers(notNewer, ahead, identical), false);
    assert.equal(covers(notNewer, ahead), true);
  }
  assert.equal(covers(RUN), false, "no recorded failure confirms nothing");
});

test("the recorded failures keep the newest commit, and any of unknown ancestry", () => {
  const { ahead, behind, diverged, unknown } = TAG_RELATION;
  const current = { sha: "new", ...RUN };
  const older = { sha: "x", ...OLDER_RUNS[0] };
  const merge = (relation) => mergeFailures({ current, recorded: [{ failure: older, relation }] });
  assert.deepEqual(mergeFailures({ current, recorded: [] }), [current]);
  assert.deepEqual(merge(ahead), [current]);
  assert.deepEqual(merge(behind), [older]);
  assert.deepEqual(merge(diverged), [older, current]);
  assert.deepEqual(merge(unknown), [older, current]);
});

test("a commit that failed in several runs keeps its newest run", () => {
  const current = { sha: "new", ...RUN };
  const merge = (run) =>
    mergeFailures({
      current,
      recorded: [{ failure: { sha: "new", ...run }, relation: TAG_RELATION.identical }],
    });
  for (const run of OLDER_RUNS) assert.deepEqual(merge(run), [current]);
  for (const run of NEWER_RUNS) assert.deepEqual(merge(run), [{ sha: "new", ...run }]);
});
