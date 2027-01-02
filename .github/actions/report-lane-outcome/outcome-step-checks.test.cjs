"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { schema, schemaErrors } = require("./record-schema.cjs");
const {
  readRecord,
  runOutcome,
  successResult,
  writeExecutionFile,
} = require("./outcome-step-fixtures.cjs");

const shellRun = (ids, ok = []) =>
  writeExecutionFile([
    ...ids.flatMap((id) => [
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id, name: "Bash", input: { command: "gh pr diff 7" } }],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content: ok.includes(id) ? "ok" : "Exit code 1",
              is_error: !ok.includes(id),
            },
          ],
        },
      },
    ]),
    successResult({ num_turns: 3, permission_denials: [] }),
  ]);

test("with detect-failed-shell, a green run whose three allowed Bash calls all failed stays a success, flagged by a warning and the record", async () => {
  const executionFile = shellRun(["b1", "b2", "b3"]);
  const off = await runOutcome({ outcome: "success", executionFile });
  assert.equal(off.outputs.review_ran, "true", "without the input the plain success rule holds");
  assert.deepEqual(off.errors, []);
  assert.deepEqual(off.warnings, [], "without the input nothing is flagged");

  const { outputs, errors, warnings, notices, failed } = await runOutcome({
    outcome: "success",
    executionFile,
    detectFailedShell: "true",
    laneId: "pr-review-security",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
  });
  assert.equal(outputs.review_failed, "false", "a shell-failed run does not fail the lane");
  assert.equal(outputs.review_ran, "true", "a shell-failed run concludes as the success it was");
  assert.equal(outputs.failure_class, undefined, "a shell-failed run carries no failure class");
  assert.deepEqual(errors, []);
  assert.deepEqual(failed, []);
  assert.deepEqual(notices, []);
  assert.equal(warnings.length, 1);
  assert.ok(
    warnings[0].startsWith(
      "Claude review completed, shell-failed: " +
        "all 3 allowed Bash call(s) failed, so the review ran with no working shell. lane-outcome {",
    ),
    warnings[0],
  );
  const record = readRecord(warnings[0]);
  assert.equal(record.outcome, "success");
  assert.equal(record.shellFailed, true);
  assert.equal("class" in record, false, "the record carries no failure class");
  assert.equal(outputs.record, JSON.stringify(record));
});

test("with detect-failed-shell, one normal non-zero exit is still a review unless the caller lowers the minimum", async () => {
  const one = shellRun(["b1"]);
  const kept = await runOutcome({
    outcome: "success",
    executionFile: one,
    detectFailedShell: "true",
  });
  assert.equal(kept.outputs.review_ran, "true");
  assert.deepEqual(kept.errors, []);
  assert.deepEqual(kept.warnings, []);
  const lowered = await runOutcome({
    outcome: "success",
    executionFile: one,
    detectFailedShell: "true",
    failedShellMinCalls: "1",
  });
  assert.equal(lowered.outputs.review_ran, "true");
  assert.equal(lowered.warnings.length, 1);
  assert.match(lowered.warnings[0], /^Claude review completed, shell-failed: /u);
  for (const bad of ["0", "two", "-1"]) {
    const { failed, outputs } = await runOutcome({
      outcome: "success",
      executionFile: one,
      detectFailedShell: "true",
      failedShellMinCalls: bad,
    });
    assert.deepEqual(failed, ["failed-shell-min-calls must be a whole number from 1."], bad);
    assert.equal("review_ran" in outputs, false, bad);
  }
});

test("with detect-failed-shell, a run with one working Bash call is still a review, and incomplete is reported first", async () => {
  const ran = await runOutcome({
    outcome: "success",
    executionFile: shellRun(["b1", "b2", "b3", "b4"], ["b4"]),
    detectFailedShell: "true",
  });
  assert.equal(ran.outputs.review_ran, "true");
  assert.deepEqual(ran.errors, []);
  assert.deepEqual(ran.warnings, []);

  const both = await runOutcome({
    outcome: "success",
    executionFile: shellRun(["b1", "b2", "b3"]),
    detectFailedShell: "true",
    requireCompletion: "true",
    completion: "no summary",
  });
  assert.equal(both.outputs.failure_class, "incomplete");
  assert.equal(both.errors.length, 1);
});

const unpostedRun = () => writeExecutionFile([successResult({ num_turns: 61 })]);

test("a green session that returned no review to post concludes review-unposted, red, with the lane's reason", async () => {
  const { outputs, errors, failed } = await runOutcome({
    outcome: "success",
    executionFile: unpostedRun(),
    maxTurns: "75",
    laneId: "pr-review-security",
    credential: "REVIEWS_CLAUDE_API_KEY",
    requireCompletion: "true",
    completion: "the leg wrote no structured output",
    completionClass: "review-unposted",
  });
  assert.deepEqual(failed, []);
  assert.equal(outputs.failure_class, "review-unposted");
  assert.equal(outputs.review_failed, "true");
  assert.equal(outputs.review_ran, "false");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^Claude review concluded: success, review-unposted, /u);
  assert.match(errors[0], /no completed review was found: the leg wrote no structured output\./u);
  const record = readRecord(errors[0]);
  assert.equal(record.outcome, "failure");
  assert.equal(record.class, "review-unposted");
  assert.deepEqual(schemaErrors(schema, record), []);
});

test("without completion-class, or with incomplete, a failed completion check stays incomplete", async () => {
  for (const completionClass of ["", "incomplete"]) {
    const { outputs, errors } = await runOutcome({
      outcome: "success",
      executionFile: unpostedRun(),
      requireCompletion: "true",
      completion: "the review's hold is malformed",
      completionClass,
    });
    assert.equal(outputs.failure_class, "incomplete", completionClass);
    assert.match(errors[0], /^Claude review concluded: success, incomplete, /u, completionClass);
  }
});

test("a completion-class outside incomplete and review-unposted fails the step and reports nothing", async () => {
  const { outputs, errors, failed } = await runOutcome({
    outcome: "success",
    executionFile: unpostedRun(),
    requireCompletion: "true",
    completion: "no summary",
    completionClass: "max-turns",
  });
  assert.deepEqual(failed, ["completion-class must be empty, incomplete or review-unposted."]);
  assert.deepEqual(errors, []);
  assert.deepEqual(outputs, {});
});
