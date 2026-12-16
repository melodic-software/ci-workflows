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

test("reportLaneOutcome emits cache_creation_tokens, stop_reason, and fallback_reason outputs", () => {
  const actionYml = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
  for (const name of [
    "cache-creation-tokens",
    "stop-reason",
    "fallback-reason",
  ]) {
    assert.match(
      actionYml,
      new RegExp(`^\\s{2}${name}:`, "mu"),
      `report-lane-outcome/action.yml must declare output ${name}`,
    );
  }

  const dir = makeTemporaryDirectory("report-lane-otel-");
  const executionFile = path.join(dir, "execution.json");
  fs.writeFileSync(
    executionFile,
    JSON.stringify([
      {
        type: "assistant",
        message: {
          stop_reason: "max_tokens",
          content: [{ type: "text", text: "Partial review." }],
        },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 3,
        duration_ms: 8100,
        total_cost_usd: 0.065,
        usage: {
          input_tokens: 900,
          output_tokens: 300,
          cache_read_input_tokens: 2000,
          cache_creation_input_tokens: 450,
        },
      },
    ]),
    "utf8",
  );

  const { core, outputs } = createFakeCore();
  reportLaneOutcome({
    core,
    env: {
      LANE_OUTCOME: "success",
      LANE_NAME: "Claude review",
      EXECUTION_FILE: executionFile,
      LANE_ID: "code-review",
      CREDENTIAL: "CLAUDE_CODE_OAUTH_TOKEN",
      FALLBACK_REASON: "credit-stop",
    },
  });

  assert.equal(outputs.cache_creation_tokens, "450");
  assert.equal(outputs.stop_reason, "max_tokens");
  assert.equal(outputs.fallback_reason, "credit-stop");
});

test("reportLaneOutcome writes the job-id input as the record's jobId and warns on one that is not a job key", () => {
  const run = (jobId) => {
    const fake = createFakeCore();
    reportLaneOutcome({
      core: fake.core,
      env: {
        LANE_OUTCOME: "failure",
        LANE_NAME: "code-review",
        EXECUTION_FILE: "",
        LANE_ID: "code-review",
        CREDENTIAL: "CLAUDE_CODE_OAUTH_TOKEN",
        LEG_JOB_ID: jobId,
      },
    });
    return { record: JSON.parse(fake.outputs.record), warnings: fake.warnings };
  };
  const named = run("code-review-p01-primary");
  assert.equal(named.record.jobId, "code-review-p01-primary");
  assert.deepEqual(named.warnings, []);
  const refused = run("code-review p01");
  assert.equal(Object.hasOwn(refused.record, "jobId"), false);
  assert.equal(
    refused.record.lane,
    "code-review",
    "the record is still written",
  );
  assert.equal(refused.warnings.length, 1);
  assert.match(refused.warnings[0], /job-id is not a job key/u);
});
