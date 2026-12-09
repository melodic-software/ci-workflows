"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const { reportLaneOutcome } = require("./report.cjs");

function createFakeCore() {
  const outputs = {};
  const errors = [];
  const warnings = [];
  const notices = [];
  const failed = [];
  return {
    outputs,
    errors,
    warnings,
    notices,
    failed,
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      error: (message) => errors.push(message),
      warning: (message) => warnings.push(message),
      notice: (message) => notices.push(message),
      setFailed: (message) => failed.push(message),
    },
  };
}

test("reportLaneOutcome rejects invalid wiring inputs before reporting", () => {
  for (const [env, pattern] of [
    [{ FALLBACK_REASON: "bogus" }, /fallback-reason must be empty or one of/u],
    [
      { FAILED_SHELL_MIN_CALLS: "0" },
      /failed-shell-min-calls must be a whole number/u,
    ],
    [{ COMPLETION_CLASS: "unknown" }, /completion-class must be empty/u],
  ]) {
    const { core, failed, outputs } = createFakeCore();
    reportLaneOutcome({ core, env });
    assert.equal(failed.length, 1);
    assert.match(failed[0], pattern);
    assert.equal(outputs.review_failed, undefined);
    assert.equal(outputs.review_ran, undefined);
  }
});

test("reportLaneOutcome emits telemetry outputs and notice on valid success", () => {
  const dir = makeTemporaryDirectory("report-lane-ok-");
  const executionFile = path.join(dir, "execution.json");
  fs.writeFileSync(
    executionFile,
    JSON.stringify([
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 4,
        duration_ms: 12345,
        total_cost_usd: 0.125,
        usage: {
          input_tokens: 1000,
          output_tokens: 250,
          cache_read_input_tokens: 500,
        },
      },
    ]),
    "utf8",
  );
  const { core, outputs, notices, errors } = createFakeCore();
  reportLaneOutcome({
    core,
    env: {
      LANE_OUTCOME: "success",
      LANE_NAME: "Claude review",
      EXECUTION_FILE: executionFile,
      LANE_ID: "code-review",
      CREDENTIAL: "CLAUDE_CODE_OAUTH_TOKEN",
    },
  });
  assert.equal(outputs.review_failed, "false");
  assert.equal(outputs.review_ran, "true");
  assert.equal(outputs.duration_ms, "12345");
  assert.equal(outputs.cost_usd, "0.125");
  assert.equal(outputs.input_tokens, "1000");
  assert.equal(outputs.output_tokens, "250");
  assert.equal(outputs.cache_read_tokens, "500");
  assert.equal(errors.length, 0);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^Claude review completed\./u);
});

test("reportLaneOutcome marks success without execution evidence as skipped-validation", () => {
  const { core, outputs, warnings } = createFakeCore();
  reportLaneOutcome({
    core,
    env: {
      LANE_OUTCOME: "success",
      LANE_NAME: "Claude review",
      EXECUTION_FILE: "",
    },
  });
  assert.equal(outputs.failure_class, "skipped-validation");
  assert.equal(outputs.review_failed, "false");
  assert.equal(outputs.review_ran, "false");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /skipped-validation/u);
});

test("reportLaneOutcome classifies timeout via injected clock and downgrades handoff to notice", () => {
  const { core, outputs, notices, errors } = createFakeCore();
  reportLaneOutcome({
    core,
    env: {
      LANE_OUTCOME: "failure",
      LANE_NAME: "Claude security review",
      EXECUTION_FILE: "",
      STEP_STARTED_AT: "1000",
      STEP_TIMEOUT_MINUTES: "10",
      LANE_ID: "security-review",
      CREDENTIAL: "CLAUDE_CODE_OAUTH_TOKEN",
      HANDOFF: "true",
    },
    now: () => 1601 * 1000,
  });
  assert.equal(outputs.failure_class, "timeout");
  assert.equal(outputs.review_failed, "true");
  assert.equal(outputs.review_ran, "false");
  assert.equal(errors.length, 0);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /not a security signal/u);
});
