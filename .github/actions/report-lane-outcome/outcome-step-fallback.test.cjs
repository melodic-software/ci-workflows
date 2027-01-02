"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  failedResult,
  limitEvent,
  readRecord,
  runOutcome,
  successResult,
  writeExecutionFile,
} = require("./outcome-step-fixtures.cjs");

test("a fallback reason rides beside the credential on the notice's and the error's record", async () => {
  const succeeded = writeExecutionFile([successResult({ num_turns: 5 })]);
  const ok = await runOutcome({
    outcome: "success",
    executionFile: succeeded,
    credential: "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN",
    fallbackReason: "credit-stop",
    laneId: "intake-triage",
  });
  assert.deepEqual(ok.failed, []);
  assert.equal(ok.notices.length, 1);
  const okRecord = readRecord(ok.notices[0]);
  assert.equal(okRecord.credential.secret, "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN");
  assert.deepEqual(okRecord.fallback, { reason: "credit-stop" });
  assert.equal(okRecord.turns, 5);
  const authFailed = writeExecutionFile([failedResult({ num_turns: 1, api_error_status: 401 })]);
  const failed = await runOutcome({
    outcome: "failure",
    executionFile: authFailed,
    credential: "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN",
    fallbackReason: "no-key",
    laneId: "intake-triage",
  });
  assert.equal(failed.errors.length, 1);
  const failedRecord = readRecord(failed.errors[0]);
  assert.equal(failedRecord.class, "auth");
  assert.deepEqual(failedRecord.fallback, { reason: "no-key" });
  assert.equal(failedRecord.turns, 1);
  const none = await runOutcome({
    outcome: "success",
    executionFile: succeeded,
    credential: "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN",
    laneId: "intake-triage",
  });
  assert.equal("fallback" in readRecord(none.notices[0]), false);
});

test("an auth fallback reason, a rejected key, is recorded beside the credential", async () => {
  const succeeded = writeExecutionFile([successResult({ num_turns: 2 })]);
  const run = await runOutcome({
    outcome: "success",
    executionFile: succeeded,
    credential: "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN",
    fallbackReason: "auth",
    laneId: "intake-triage",
  });
  assert.deepEqual(run.failed, []);
  assert.equal(run.notices.length, 1);
  const record = readRecord(run.notices[0]);
  assert.equal(record.credential.secret, "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN");
  assert.deepEqual(record.fallback, { reason: "auth" });
  assert.equal(record.turns, 2);
});

test("a fallback reason outside the closed list fails the step and reports nothing", async () => {
  const file = writeExecutionFile([successResult({ num_turns: 5 })]);
  for (const outcome of ["success", "failure"]) {
    for (const fallbackReason of ["Auth", "Credit-Stop", " credit-stop"]) {
      const run = await runOutcome({ outcome, executionFile: file, fallbackReason });
      const label = `${outcome}/${JSON.stringify(fallbackReason)}`;
      assert.equal(run.failed.length, 1, label);
      assert.match(run.failed[0], /credit-stop/u, label);
      assert.match(run.failed[0], /no-key/u, label);
      assert.match(run.failed[0], /\bauth\b/u, label);
      assert.deepEqual(run.notices, [], label);
      assert.deepEqual(run.errors, [], label);
      assert.deepEqual(run.warnings, [], label);
      assert.deepEqual(run.outputs, {}, label);
    }
  }
});

test('a failing key leg that did not hand off stays an error; only handoff "true" makes it a notice', async () => {
  const file = writeExecutionFile([
    failedResult({ num_turns: 1, usage: { input_tokens: 0, output_tokens: 0 } }),
  ]);
  const leg = (handoff) =>
    runOutcome({
      outcome: "failure",
      executionFile: file,
      lane: "Claude intake triage",
      laneId: "intake-triage",
      credential: "AUTOMATIONS_CLAUDE_API_KEY",
      knownFailureClass: "credit-stop",
      handoff,
    });
  for (const handoff of ["false", "", "True", "true "]) {
    const { errors, notices } = await leg(handoff);
    assert.equal(errors.length, 1, JSON.stringify(handoff));
    assert.equal(notices.length, 0, JSON.stringify(handoff));
    assert.equal("handoff" in readRecord(errors[0]), false, JSON.stringify(handoff));
  }
  const handedOff = await leg("true");
  assert.equal(handedOff.errors.length, 0);
  assert.equal(readRecord(handedOff.notices[0]).handoff, true);
});

test("a handoff from a caller with lane-id is a notice even when no record can be written", async () => {
  const file = writeExecutionFile([limitEvent(), failedResult({ api_error_status: 429 })]);
  for (const credential of ["", "fallback-claude-code-oauth-token"]) {
    const { errors, notices, warnings } = await runOutcome({
      outcome: "failure",
      executionFile: file,
      laneId: "pr-review",
      credential,
      knownFailureClass: "rate-limit",
      handoff: "true",
    });
    assert.equal(errors.length, 0, credential);
    assert.equal(notices.length, 1, credential);
    assert.match(notices[0], /exited with: failure, rate-limit\)/u, credential);
    assert.equal(readRecord(notices[0]), null, credential);
    assert.deepEqual(
      warnings,
      ["Claude review wrote no lane record: credential is empty or invalid."],
      credential,
    );
  }
});
