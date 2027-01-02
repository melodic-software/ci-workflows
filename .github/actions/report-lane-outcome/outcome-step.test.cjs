"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const {
  LEGACY_TOKEN,
  failedResult,
  limitEvent,
  readRecord,
  runOutcome,
  successResult,
  writeExecutionFile,
} = require("./outcome-step-fixtures.cjs");

const temporaryDirectory = makeTemporaryDirectory("outcome-");

test("a success with execution evidence is a review that ran", async () => {
  const file = writeExecutionFile([successResult({ num_turns: 12 })]);
  const { outputs, errors, warnings, failed } = await runOutcome({
    outcome: "success",
    executionFile: file,
  });
  assert.equal(outputs.review_failed, "false");
  assert.equal(outputs.review_ran, "true");
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(failed, []);
});

test("a success with no execution evidence is the validation-skip shape, not a review", async () => {
  for (const executionFile of ["", path.join(temporaryDirectory, "never-written.json")]) {
    const { outputs, errors, warnings } = await runOutcome({ outcome: "success", executionFile });
    assert.equal(outputs.review_failed, "false", executionFile);
    assert.equal(outputs.review_ran, "false", executionFile);
    assert.equal(outputs.failure_class, "skipped-validation", executionFile);
    assert.deepEqual(errors, [], executionFile);
    assert.equal(warnings.length, 1, executionFile);

    assert.match(
      warnings[0],
      /^Claude review concluded: success, skipped-validation, /u,
      executionFile,
    );
    assert.doesNotMatch(warnings[0], LEGACY_TOKEN, executionFile);
  }
});

test("a genuine failure still classifies and reports as failed", async () => {
  const file = writeExecutionFile([failedResult({ num_turns: 1, api_error_status: 401 })]);
  const { outputs, errors } = await runOutcome({ outcome: "failure", executionFile: file });
  assert.equal(outputs.review_failed, "true");
  assert.equal(outputs.review_ran, "false");
  assert.equal(outputs.failure_class, "auth");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^Claude review exited with: failure, auth \(/u);
  assert.doesNotMatch(errors[0], LEGACY_TOKEN);
});

test("a caller's known failure class wins over reclassifying the file", async () => {
  const file = writeExecutionFile([failedResult({ num_turns: 1, api_error_status: 401 })]);
  const known = await runOutcome({
    outcome: "failure",
    executionFile: file,
    knownFailureClass: "timeout",
  });
  assert.equal(known.outputs.failure_class, "timeout");
  assert.match(known.errors[0], /exited with: failure, timeout \(/u);
  const unsafe = await runOutcome({
    outcome: "failure",
    executionFile: file,
    knownFailureClass: "Timeout; rm",
  });
  assert.equal(unsafe.outputs.failure_class, "auth");
});

test("a review the sandbox probe kept from starting is a failure of its own class", async () => {
  const { outputs, errors, warnings } = await runOutcome({
    outcome: "skipped",
    executionFile: "",
    knownFailureClass: "sandbox-unavailable",
  });
  assert.equal(outputs.review_failed, "true");
  assert.equal(outputs.review_ran, "false");
  assert.equal(outputs.failure_class, "sandbox-unavailable");
  assert.deepEqual(warnings, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /exited with: skipped, sandbox-unavailable \(/u);
});

test("a usage limit reads as a skipped review and names its class", async () => {
  const file = writeExecutionFile([failedResult({ num_turns: 1, api_error_status: 429 })]);
  const { outputs, errors } = await runOutcome({ outcome: "failure", executionFile: file });
  assert.equal(outputs.review_failed, "true");
  assert.equal(outputs.failure_class, "rate-limit");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^AI review skipped: usage limit reached; re-run after it resets/u);
  assert.match(errors[0], /\(Claude review exited with: failure, rate-limit\)\. /u);
});

test("a usage limit on a lane that is not a review names the lane", async () => {
  const file = writeExecutionFile([failedResult({ num_turns: 1, api_error_status: 429 })]);
  const { errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    lane: "Claude intake triage",
  });
  assert.equal(errors.length, 1);
  assert.match(
    errors[0],
    /^Claude intake triage skipped: usage limit reached; re-run after it resets/u,
  );
  assert.doesNotMatch(errors[0], /AI review/u);
  assert.match(errors[0], /exited with: failure, rate-limit\)/u);
});

test("a failure with no execution file keeps the fail-path class, not the skip class", async () => {
  const { outputs } = await runOutcome({ outcome: "failure", executionFile: "" });
  assert.equal(outputs.review_failed, "true");
  assert.equal(outputs.review_ran, "false");
  assert.equal(outputs.failure_class, "no-execution");
});

test("a failed step that ran its whole timeout-minutes is a timeout", async () => {
  const startedAt = String(Math.floor(Date.now() / 1000) - 700);
  const { outputs, errors } = await runOutcome({
    outcome: "failure",
    executionFile: "",
    startedAt,
    timeoutMinutes: "11",
  });
  assert.equal(outputs.review_failed, "true");
  assert.equal(outputs.failure_class, "timeout");
  assert.match(errors[0], /exited with: failure, timeout \(/u);
});

test("a failed step that stopped inside its budget, or reported no start, is not a timeout", async () => {
  for (const [startedAt, timeoutMinutes] of [
    [String(Math.floor(Date.now() / 1000) - 600), "11"],
    ["", ""],
  ]) {
    const { outputs } = await runOutcome({
      outcome: "failure",
      executionFile: "",
      startedAt,
      timeoutMinutes,
    });
    assert.equal(outputs.failure_class, "no-execution", `${startedAt}/${timeoutMinutes}`);
  }
});

test("a run that used every turn reads as a sizing stop, not an infrastructure error", async () => {
  const file = writeExecutionFile([failedResult({ subtype: "error_max_turns", num_turns: 76 })]);
  const { outputs, errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    lane: "work-resolve-issue",
    maxTurns: "75",
    credential: "AUTOMATIONS_CLAUDE_API_KEY",
    laneId: "work-resolve-issue",
  });
  assert.equal(outputs.failure_class, "max-turns");
  assert.equal(errors.length, 1);
  const record = readRecord(errors[0]);
  assert.equal(record.turns, 76);
  assert.equal(record.maxTurns, 75);
  assert.match(
    errors[0],
    /^work-resolve-issue stopped: turn budget used \(work-resolve-issue exited with: failure, max-turns\); the work is too big for one run, split it\. /u,
  );
  assert.doesNotMatch(errors[0], /infrastructure error/u);
});

test("a credential stop reads as withheld output to inspect, not an infrastructure error", async () => {
  const file = writeExecutionFile([successResult({ num_turns: 3 })]);
  const { outputs, errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    lane: "Claude security review",
    knownFailureClass: "credential-stop",
  });
  assert.equal(outputs.failure_class, "credential-stop");
  assert.equal(errors.length, 1);
  assert.match(
    errors[0],
    /^Claude security review output withheld: the credential scan matched its log or structured output; inspect the run \(Claude security review exited with: failure, credential-stop\)\. /u,
  );
  assert.doesNotMatch(errors[0], /infrastructure error/u);
});

test("an infrastructure error no longer lists max-turns among its examples", async () => {
  const file = writeExecutionFile([
    failedResult({ subtype: "error_during_execution", num_turns: 3 }),
  ]);
  const { errors } = await runOutcome({ outcome: "failure", executionFile: file, maxTurns: "30" });
  assert.match(errors[0], /\(infrastructure error, not a code-quality signal/u);
  assert.doesNotMatch(errors[0], /max-turns exhaustion/u);
});

const MAIN_OUTPUT = {
  success: {
    outputs: { review_failed: "false", review_ran: "true" },
    errors: [],
    warnings: [],
    notices: ["Claude review completed. Findings (if any) are in the PR comments."],
    failed: [],
  },
  "validation skip": {
    outputs: {
      failure_class: "skipped-validation",
      review_detail: "(no execution file was produced)",
      review_failed: "false",
      review_ran: "false",
    },
    errors: [],
    warnings: [
      "Claude review concluded: success, skipped-validation, with no execution evidence: the action skipped itself before running (workflow-validation skip: the caller's workflow file must match the default branch's copy). Nothing was reviewed.",
    ],
    notices: [],
    failed: [],
  },
  incomplete: {
    outputs: {
      failure_class: "incomplete",
      review_detail: "(no completed review was found)",
      review_failed: "true",
      review_ran: "false",
    },
    errors: [
      "Claude review concluded: success, incomplete, no completed review was found: no summary.",
    ],
    warnings: [],
    notices: [],
    failed: [],
  },
  "credit stop, handoff set": {
    outputs: {
      failure_class: "credit-stop",
      review_detail:
        '{"subtype":"success","is_error":true,"num_turns":1,"duration_ms":null,"total_cost_usd":null,"api_error_status":null,"error_type":null,"class":"other"}',
      review_failed: "true",
      review_ran: "false",
    },
    errors: [
      'Claude review exited with: failure, credit-stop (infrastructure error, not a code-quality signal, e.g. usage limit, OIDC failure, SDK crash, or is_error result). Last SDK result: {"subtype":"success","is_error":true,"num_turns":1,"duration_ms":null,"total_cost_usd":null,"api_error_status":null,"error_type":null,"class":"other"}',
    ],
    warnings: [],
    notices: [],
    failed: [],
  },
  "usage limit": {
    outputs: {
      failure_class: "rate-limit",
      review_detail:
        '{"subtype":"success","is_error":true,"num_turns":null,"duration_ms":null,"total_cost_usd":null,"api_error_status":429,"error_type":null,"class":"rate-limit"}',
      resets_at: "2026-10-22T05:00:00Z",
      review_failed: "true",
      review_ran: "false",
    },
    errors: [
      'AI review skipped: usage limit reached; re-run after it resets (Claude review exited with: failure, rate-limit). Last SDK result: {"subtype":"success","is_error":true,"num_turns":null,"duration_ms":null,"total_cost_usd":null,"api_error_status":429,"error_type":null,"class":"rate-limit"}',
    ],
    warnings: [],
    notices: [],
    failed: [],
  },
  "1,000,000 turns": {
    outputs: { review_failed: "false", review_ran: "true" },
    errors: [],
    warnings: [],
    notices: ["Claude review completed. Findings (if any) are in the PR comments."],
    failed: [],
  },
  denied: {
    outputs: {
      failure_class: "auth",
      review_detail:
        '{"subtype":"success","is_error":true,"num_turns":1,"duration_ms":null,"total_cost_usd":null,"api_error_status":403,"error_type":null,"class":"auth"}',
      review_failed: "true",
      review_ran: "false",
    },
    errors: [
      'Claude review exited with: failure, auth (infrastructure error, not a code-quality signal, e.g. usage limit, OIDC failure, SDK crash, or is_error result). Last SDK result: {"subtype":"success","is_error":true,"num_turns":1,"duration_ms":null,"total_cost_usd":null,"api_error_status":403,"error_type":null,"class":"auth"}',
    ],
    warnings: [],
    notices: [],
    failed: [],
  },
  cancelled: {
    outputs: {
      failure_class: "no-execution",
      review_detail: "(no execution file was produced)",
      review_failed: "true",
      review_ran: "false",
    },
    errors: [
      "Claude review exited with: cancelled, no-execution (infrastructure error, not a code-quality signal, e.g. usage limit, OIDC failure, SDK crash, or is_error result). Last SDK result: (no execution file was produced)",
    ],
    warnings: [],
    notices: [],
    failed: [],
  },
  "sandbox skip": {
    outputs: {
      failure_class: "sandbox-unavailable",
      review_detail: "(no execution file was produced)",
      review_failed: "true",
      review_ran: "false",
    },
    errors: [
      "Claude review exited with: skipped, sandbox-unavailable (infrastructure error, not a code-quality signal, e.g. usage limit, OIDC failure, SDK crash, or is_error result). Last SDK result: (no execution file was produced)",
    ],
    warnings: [],
    notices: [],
    failed: [],
  },
};

test("with no lane-id, every branch writes its sentence alone", async () => {
  const creditStopText =
    'API Error: 402 {"type":"error","error":{"type":"billing_error","message":"Your credit balance is too low"},"request_id":"req_fake0000000000000000"}';
  const files = {
    ok: writeExecutionFile([
      successResult({ num_turns: 4, modelUsage: { "claude-sonnet-5": {} } }),
    ]),
    creditStop: writeExecutionFile([
      failedResult({
        num_turns: 1,
        result: creditStopText,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: { "claude-sonnet-5": {} },
      }),
    ]),
    denied: writeExecutionFile([
      failedResult({
        num_turns: 1,
        api_error_status: 403,
        result:
          'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"x","details":{"error_code":"abc_def"}},"request_id":"req_abcdefgh12"}',
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    ]),
    limited: writeExecutionFile([limitEvent(), failedResult({ api_error_status: 429 })]),
    manyTurns: writeExecutionFile([successResult({ num_turns: 1000000 })]),
  };
  const key = "AUTOMATIONS_CLAUDE_API_KEY";
  const token = "CLAUDE_CODE_OAUTH_TOKEN";
  const cases = {
    success: { outcome: "success", executionFile: files.ok, credential: token, maxTurns: "30" },
    "validation skip": { outcome: "success", executionFile: "", credential: token },
    incomplete: {
      outcome: "success",
      executionFile: files.denied,
      credential: key,
      requireCompletion: "true",
      completion: "no summary",
    },
    "credit stop, handoff set": {
      outcome: "failure",
      executionFile: files.creditStop,
      credential: key,
      knownFailureClass: "credit-stop",
      maxTurns: "30",
      handoff: "true",
    },
    "usage limit": {
      outcome: "failure",
      executionFile: files.limited,
      credential: token,
      fallbackReason: "credit-stop",
    },
    "1,000,000 turns": { outcome: "success", executionFile: files.manyTurns, credential: token },
    denied: { outcome: "failure", executionFile: files.denied, credential: key },
    cancelled: { outcome: "cancelled", executionFile: "", credential: token },
    "sandbox skip": {
      outcome: "skipped",
      executionFile: "",
      credential: token,
      knownFailureClass: "sandbox-unavailable",
    },
  };
  assert.deepEqual(Object.keys(cases), Object.keys(MAIN_OUTPUT));
  for (const [name, inputs] of Object.entries(cases)) {
    const { outputs, errors, warnings, notices, failed } = await runOutcome(inputs);
    assert.deepEqual({ outputs, errors, warnings, notices, failed }, MAIN_OUTPUT[name], name);
  }
});
