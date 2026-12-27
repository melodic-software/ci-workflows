"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  DECISION,
  ISSUE_STATE,
  JOB_RESULT,
  PROMOTION_JOB,
  TAG_RELATION,
  assertCommitSha,
  decidePromotion,
  parseNeeds,
  planIssue,
} = require("./policy.cjs");

const needs = (jobs) => JSON.stringify(jobs);
const { success, failure, cancelled, skipped } = JOB_RESULT;

test("only a canary whose every job succeeded passes", () => {
  assert.equal(
    parseNeeds(needs({ a: { result: success }, b: { result: success } })).canaryPassed,
    true,
  );
  for (const result of [failure, cancelled, skipped]) {
    const parsed = parseNeeds(needs({ a: { result: success }, b: { result } }));
    assert.equal(parsed.canaryPassed, false, result);
    assert.deepEqual(parsed.failedJobs, [{ job: "b", result }]);
  }
});

test("the promotion job is no canary job", () => {
  const parsed = parseNeeds(
    needs({ a: { result: success }, [PROMOTION_JOB]: { result: failure, outputs: {} } }),
  );
  assert.equal(parsed.canaryPassed, true);
  assert.equal(parsed.promotionResult, failure);
  assert.deepEqual(parsed.failedJobs, [{ job: PROMOTION_JOB, result: failure }]);
  assert.throws(
    () => parseNeeds(needs({ [PROMOTION_JOB]: { result: success } })),
    /no canary job/u,
  );
});

test("needs that are empty or malformed are refused", () => {
  assert.throws(() => parseNeeds("{}"), /no canary job/u);
  assert.throws(() => parseNeeds(""), SyntaxError);
  assert.throws(() => parseNeeds(needs({ a: { result: "neutral" } })), /unknown result/u);
  assert.throws(() => parseNeeds(needs({ "a`](x)": { result: success } })), /not a job id/u);
});

test("a commit is named by its full SHA only", () => {
  assert.equal(assertCommitSha("a".repeat(40), "x"), "a".repeat(40));
  for (const value of [undefined, "", "a".repeat(39), "A".repeat(40), `${"a".repeat(40)}\n`])
    assert.throws(() => assertCommitSha(value, "x"), /x is not a full commit SHA/u);
});

test("the decision for each canary result and tag relation", () => {
  const { absent, ahead, identical, behind, diverged } = TAG_RELATION;
  const { promote, current, freeze, superseded, refuse } = DECISION;
  const table = [
    [absent, promote, freeze],
    [ahead, promote, freeze],
    [identical, current, freeze],
    [behind, superseded, superseded],
    [diverged, refuse, freeze],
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

test("the tracking issue closes only when the tag moved", () => {
  const plan = (decision, promotionResult, promoted = false) =>
    planIssue({ decision, promotionResult, promoted });
  assert.equal(plan(DECISION.current, success, true), ISSUE_STATE.close);
  assert.equal(plan(DECISION.current, success), ISSUE_STATE.none);
  assert.equal(plan(DECISION.superseded, skipped), ISSUE_STATE.none);
  assert.equal(plan(DECISION.freeze, skipped), ISSUE_STATE.open);
  assert.equal(plan(DECISION.refuse, failure), ISSUE_STATE.open);
  assert.equal(plan(DECISION.promote, failure), ISSUE_STATE.open);
});
