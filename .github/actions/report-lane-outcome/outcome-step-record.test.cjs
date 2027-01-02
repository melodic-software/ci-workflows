"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const {
  COUNT_MAX,
  CREDENTIAL_PATTERN,
  FAILURE_CLASSES,
  FALLBACK_REASONS,
  LANE_ID_PATTERN,
  MAX_MODELS,
  SECRET_NAME_PATTERN,
  WINDOW_PATTERN,
} = require("./classify.cjs");
const { schema, schemaErrors } = require("./record-schema.cjs");
const {
  LEGACY_TOKEN,
  MARKER,
  failedResult,
  limitEvent,
  readRecord,
  runOutcome,
  successResult,
  writeExecutionFile,
} = require("./outcome-step-fixtures.cjs");

const temporaryDirectory = makeTemporaryDirectory("outcome-");

test("a limit stop puts resets, credential, turns, max-turns and models on the record", async () => {
  const file = writeExecutionFile([
    limitEvent({ resetsAt: 1767225600 }),
    failedResult({ num_turns: 3, api_error_status: 429, modelUsage: { "claude-sonnet-5": {} } }),
  ]);
  const { outputs, errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    maxTurns: "30",
    laneId: "pr-review",
  });
  assert.equal(errors.length, 1);
  const record = readRecord(errors[0]);
  assert.equal(record.class, "rate-limit");
  assert.deepEqual(record.resets, { at: "2026-01-01T00:00:00Z", window: "five_hour" });
  assert.equal(record.credential.secret, "CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(record.turns, 3);
  assert.equal(record.maxTurns, 30);
  assert.deepEqual(record.models, ["claude-sonnet-5"]);
  assert.doesNotMatch(errors[0], LEGACY_TOKEN);
  assert.equal(outputs.resets_at, "2026-01-01T00:00:00Z");
});

test("a non-limit failure carries the record but no resets", async () => {
  const file = writeExecutionFile([
    { type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1767225600 } },
    failedResult({ num_turns: 1, api_error_status: 401 }),
  ]);
  const { outputs, errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    laneId: "pr-review",
  });
  const record = readRecord(errors[0]);
  assert.equal(record.class, "auth");
  assert.equal(record.credential.secret, "CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(record.turns, 1);
  assert.equal("resets" in record, false);
  assert.doesNotMatch(errors[0], LEGACY_TOKEN);
  assert.equal(outputs.resets_at, undefined);
});

test("a success writes a notice with turn headroom and models, and no class", async () => {
  const file = writeExecutionFile([
    successResult({ num_turns: 11, modelUsage: { "claude-sonnet-5": {}, "claude-haiku-5": {} } }),
  ]);
  const { outputs, errors, notices } = await runOutcome({
    outcome: "success",
    executionFile: file,
    maxTurns: "30",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    laneId: "pr-review",
  });
  assert.deepEqual(errors, []);
  assert.equal(outputs.review_ran, "true");
  assert.equal(notices.length, 1);
  const record = readRecord(notices[0]);
  assert.equal(record.turns, 11);
  assert.equal(record.maxTurns, 30);
  assert.deepEqual(record.models, ["claude-sonnet-5", "claude-haiku-5"]);
  assert.equal("class" in record, false);
  assert.doesNotMatch(notices[0], LEGACY_TOKEN);
});

test("a 403 the launcher stopped is recorded with its error type, code and request id", async () => {
  const file = writeExecutionFile([
    failedResult({
      num_turns: 1,
      api_error_status: 403,
      result:
        'API Error: 403 {"type":"error","error":{"type":"permission_error",' +
        '"message":"not permitted","details":{"error_code":"workspace_access_denied"}},' +
        '"request_id":"req_fake0000000000000000"}',
      usage: { input_tokens: 0, output_tokens: 0 },
    }),
  ]);
  const run = await runOutcome({
    outcome: "failure",
    executionFile: file,
    lane: "Claude intake triage",
    credential: "AUTOMATIONS_CLAUDE_API_KEY",
    knownFailureClass: "auth",
    laneId: "intake-triage",
  });
  assert.equal(run.errors.length, 1);
  const record = readRecord(run.errors[0]);
  assert.equal(record.class, "auth");
  assert.deepEqual(record.error, {
    type: "permission_error",
    code: "workspace_access_denied",
    requestId: "req_fake0000000000000000",
  });
  assert.equal(record.credential.secret, "AUTOMATIONS_CLAUDE_API_KEY");
  assert.equal(record.turns, 1);
  assert.equal(run.errors[0].includes("not permitted"), false);
});

const contractExamples = [
  '{"v":1,"lane":"intake-triage","outcome":"failure","class":"credit-stop","credential":{"secret":"AUTOMATIONS_CLAUDE_API_KEY","kind":"api-key","role":"AUTOMATIONS"},"handoff":true,"error":{"type":"billing_error","requestId":"req_fake0000000000000000"},"turns":1,"maxTurns":30,"models":["model-name-from-modelUsage"]}',
  '{"v":1,"lane":"intake-triage","outcome":"success","credential":{"secret":"AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN","kind":"oauth-token","role":"AUTOMATIONS"},"fallback":{"reason":"credit-stop"},"turns":5,"models":["model-name-from-modelUsage"]}',
  '{"v":1,"lane":"pr-review","outcome":"failure","class":"rate-limit","credential":{"secret":"CLAUDE_CODE_OAUTH_TOKEN","kind":"oauth-token"},"resets":{"at":"2026-10-22T05:00:00Z","window":"five_hour"}}',
  '{"v":1,"lane":"intake-triage","outcome":"success","credential":{"secret":"FALLBACK_CLAUDE_CODE_OAUTH_TOKEN","kind":"oauth-token","role":"FALLBACK"},"fallback":{"reason":"limit-stop"},"turns":4,"models":["model-name-from-modelUsage"]}',
].map((line) => JSON.parse(line));
const [keyLegExample, subscriptionLegExample, reviewLimitExample, fallbackLegExample] =
  contractExamples;

test("the schema accepts the contract's four examples and rejects malformed records", () => {
  assert.equal(contractExamples.length, 4);
  for (const example of contractExamples) {
    assert.deepEqual(schemaErrors(schema, example), [], JSON.stringify(example));
  }
  const good = reviewLimitExample;
  const credential = { secret: "CLAUDE_CODE_OAUTH_TOKEN", kind: "oauth-token" };
  for (const bad of [
    { ...good, v: 2 },
    { ...good, lane: "PR Review" },
    { ...good, outcome: "skipped" },
    { ...good, outcome: "incomplete" },
    { v: 1, lane: "pr-review", outcome: "failure", credential },
    { v: 1, lane: "pr-review", outcome: "success" },
    { ...good, credential: { secret: "CLAUDE_CODE_OAUTH_TOKEN", kind: "token" } },
    { ...good, credential: { secret: "lower_case", kind: "oauth-token" } },
    { ...good, fallback: { reason: "Auth" } },
    { ...good, turns: -1 },
    { ...good, costUsd: -1 },
    { ...good, costUsd: "0.25" },
    { ...good, models: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] },
    { ...good, usage: { input: -1 } },
    { ...good, usage: { cacheRead: 1.5 } },
    { ...good, windows: { five_hour: { utilization: 1.2, status: "allowed" } } },
    { ...good, windows: { seven_day: { status: "ok" } } },
    { ...good, windows: { overage: { utilization: 0.5 } } },
    { ...good, windows: { five_hour: { resetsAt: "soon", status: "allowed" } } },
  ]) {
    assert.notDeepEqual(schemaErrors(schema, bad), [], JSON.stringify(bad));
  }
});

test("with a lane id and a credential, every message carries one record that validates", async () => {
  const succeeded = writeExecutionFile([successResult({ num_turns: 4 })]);
  const runs = [
    { outcome: "success", executionFile: succeeded },
    {
      outcome: "success",
      executionFile: succeeded,
      requireCompletion: "true",
      completion: "no summary",
    },
    { outcome: "success", executionFile: "" },
    { outcome: "skipped", executionFile: "", knownFailureClass: "sandbox-unavailable" },
    {
      outcome: "failure",
      executionFile: writeExecutionFile([failedResult({ num_turns: 1, api_error_status: 429 })]),
    },
    { outcome: "failure", executionFile: "" },
  ];
  for (const run of runs) {
    const label = JSON.stringify(run);
    const { errors, warnings, notices, outputs } = await runOutcome({
      ...run,
      laneId: "pr-review",
      credential: "CLAUDE_CODE_OAUTH_TOKEN",
    });
    const messages = [...errors, ...warnings, ...notices];
    assert.equal(messages.length, 1, label);
    assert.equal(messages[0].split(MARKER).length, 2, label);
    const record = readRecord(messages[0]);
    assert.equal(outputs.record, JSON.stringify(record), label);
    assert.equal(messages[0].includes(`${MARKER}${outputs.record}`), true, label);
    assert.deepEqual(schemaErrors(schema, record), [], label);
    assert.equal(record.lane, "pr-review", label);
    assert.deepEqual(
      record.credential,
      { secret: "CLAUDE_CODE_OAUTH_TOKEN", kind: "oauth-token" },
      label,
    );
  }
});

test("the run's list-price cost reaches the record on a success and a failure, and validates", async () => {
  for (const [outcome, result] of [
    ["success", successResult({ num_turns: 4, total_cost_usd: 0.5 })],
    ["failure", failedResult({ num_turns: 1, api_error_status: 429, total_cost_usd: 0 })],
  ]) {
    const { errors, notices } = await runOutcome({
      outcome,
      executionFile: writeExecutionFile([result]),
      laneId: "pr-verify",
      credential: "AUTOMATIONS_CLAUDE_API_KEY",
    });
    const record = readRecord([...errors, ...notices][0]);
    assert.deepEqual(schemaErrors(schema, record), [], outcome);
    assert.equal(record.costUsd, result.total_cost_usd, outcome);
  }
});

test("the record sits before the free text and survives a 5,000-character SDK result", async () => {
  const file = writeExecutionFile([
    failedResult({ subtype: "x".repeat(5000), num_turns: 2, api_error_status: 401 }),
  ]);
  const { errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    laneId: "pr-review",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
  });
  assert.equal(errors.length, 1);
  assert.ok(errors[0].length > 5000);
  assert.ok(errors[0].indexOf(MARKER) < errors[0].indexOf("Last SDK result:"));
  const record = readRecord(errors[0].slice(0, 4096));
  assert.deepEqual(schemaErrors(schema, record), []);
  assert.deepEqual(record, {
    v: 1,
    lane: "pr-review",
    outcome: "failure",
    class: "auth",
    credential: { secret: "CLAUDE_CODE_OAUTH_TOKEN", kind: "oauth-token" },
    turns: 2,
  });
});

test("the intake subscription leg after a credit stop writes the contract's success example", async () => {
  const file = writeExecutionFile([
    successResult({ num_turns: 5, modelUsage: { "model-name-from-modelUsage": {} } }),
  ]);
  const { notices } = await runOutcome({
    outcome: "success",
    executionFile: file,
    lane: "Claude intake triage",
    laneId: "intake-triage",
    credential: "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN",
    fallbackReason: "credit-stop",
  });
  assert.equal(notices.length, 1);
  assert.deepEqual(readRecord(notices[0]), subscriptionLegExample);
});

test("a review lane's usage limit writes the contract's rate-limit example", async () => {
  const file = writeExecutionFile([limitEvent(), failedResult({ api_error_status: 429 })]);
  const { errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    laneId: "pr-review",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
  });
  assert.equal(errors.length, 1);
  assert.deepEqual(readRecord(errors[0]), reviewLimitExample);
  assert.doesNotMatch(errors[0], LEGACY_TOKEN);
});

test("a key leg that handed off on a credit stop writes the contract's key-leg example", async () => {
  const file = writeExecutionFile([
    failedResult({
      num_turns: 1,
      result:
        'API Error: 402 {"type":"error","error":{"type":"billing_error",' +
        '"message":"Your credit balance is too low"},"request_id":"req_fake0000000000000000"}',
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: { "model-name-from-modelUsage": {} },
    }),
  ]);
  const handedOff = await runOutcome({
    outcome: "failure",
    executionFile: file,
    lane: "Claude intake triage",
    laneId: "intake-triage",
    credential: "AUTOMATIONS_CLAUDE_API_KEY",
    knownFailureClass: "credit-stop",
    maxTurns: "30",
    handoff: "true",
  });
  assert.deepEqual(handedOff.errors, []);
  assert.equal(handedOff.notices.length, 1);
  assert.deepEqual(readRecord(handedOff.notices[0]), keyLegExample);
  const notHandedOff = await runOutcome({
    outcome: "failure",
    executionFile: file,
    laneId: "intake-triage",
    credential: "AUTOMATIONS_CLAUDE_API_KEY",
    knownFailureClass: "credit-stop",
    handoff: "false",
  });
  assert.equal("handoff" in readRecord(notHandedOff.errors[0]), false);
});

test("the step outcome and class map to the record's outcome", async () => {
  const succeeded = writeExecutionFile([successResult({ num_turns: 1 })]);
  const startedLongAgo = String(Math.floor(Date.now() / 1000) - 700);
  const skip = { executionFile: "", knownFailureClass: "skipped-validation" };
  for (const [run, expected] of [
    [{ outcome: "success", executionFile: succeeded }, ["success", undefined]],
    [{ outcome: "success", executionFile: "" }, ["skip", "skipped-validation"]],
    [
      { outcome: "success", executionFile: succeeded, requireCompletion: "true" },
      ["failure", "incomplete"],
    ],
    [{ outcome: "cancelled", executionFile: "" }, ["cancellation", "no-execution"]],
    [
      { outcome: "skipped", ...skip, knownFailureClass: "sandbox-unavailable" },
      ["skip", "sandbox-unavailable"],
    ],
    [{ outcome: "failure", ...skip }, ["failure", "skipped-validation"]],
    [{ outcome: "cancelled", ...skip }, ["cancellation", "skipped-validation"]],
    [
      { outcome: "failure", executionFile: succeeded, knownFailureClass: "credential-stop" },
      ["failure", "credential-stop"],
    ],
    [
      { outcome: "failure", executionFile: "", startedAt: startedLongAgo, timeoutMinutes: "11" },
      ["timeout", "timeout"],
    ],
    [{ outcome: "failure", executionFile: "" }, ["failure", "no-execution"]],
  ]) {
    const { errors, warnings, notices } = await runOutcome({
      ...run,
      laneId: "pr-review",
      credential: "CLAUDE_CODE_OAUTH_TOKEN",
    });
    const record = readRecord([...errors, ...warnings, ...notices][0]);
    assert.deepEqual([record.outcome, record.class], expected, JSON.stringify(run));
  }
});

test("a caller that sets lane-id but cannot get a record gets the sentence alone and a warning naming what is missing", async () => {
  const file = writeExecutionFile([successResult({ num_turns: 3 })]);
  for (const [inputs, missing] of [
    [
      { laneId: "Pr Review", credential: "CLAUDE_CODE_OAUTH_TOKEN" },
      /\blane-id is empty or invalid\./u,
    ],
    [{ laneId: "pr-review" }, /\bcredential is empty or invalid\./u],
    [{ laneId: "pr-review", credential: "CLAUDE_API_KEY" }, /\bcredential is empty or invalid\./u],
    [{ laneId: "Pr Review" }, /\blane-id and credential are empty or invalid\./u],
  ]) {
    const label = JSON.stringify(inputs);
    const { notices, warnings, outputs } = await runOutcome({
      outcome: "success",
      executionFile: file,
      ...inputs,
    });
    assert.equal(notices.length, 1, label);
    assert.equal(notices[0].includes(MARKER), false, label);
    assert.equal("record" in outputs, false, label);
    assert.equal(
      notices[0],
      "Claude review completed. Findings (if any) are in the PR comments.",
      label,
    );
    assert.equal(warnings.length, 1, label);
    assert.match(warnings[0], missing, label);
    assert.doesNotMatch(warnings[0], /class=|credential=|lane-outcome /u, label);
  }
});

test("a caller with no lane-id, credential-only or neither, gets the sentence alone and no warning", async () => {
  const file = writeExecutionFile([successResult({ num_turns: 3 })]);
  for (const credential of ["", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_API_KEY"]) {
    const { notices, warnings } = await runOutcome({
      outcome: "success",
      executionFile: file,
      credential,
    });
    assert.equal(notices.length, 1, credential);
    assert.equal(notices[0].includes(MARKER), false, credential);
    assert.deepEqual(warnings, [], credential);
  }
});

test("the fallback leg after a subscription limit stop writes the contract's fallback example", async () => {
  const file = writeExecutionFile([
    successResult({ num_turns: 4, modelUsage: { "model-name-from-modelUsage": {} } }),
  ]);
  const { notices } = await runOutcome({
    outcome: "success",
    executionFile: file,
    lane: "Claude intake triage",
    laneId: "intake-triage",
    credential: "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
    fallbackReason: "limit-stop",
  });
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0], LEGACY_TOKEN);
  assert.deepEqual(readRecord(notices[0]), fallbackLegExample);
});

test("the schema states the emitter's own patterns, closed sets and limits", () => {
  const { properties } = schema;
  assert.equal(properties.lane.pattern, LANE_ID_PATTERN.source);
  assert.deepEqual(properties.class.enum, FAILURE_CLASSES);
  assert.equal(properties.credential.properties.secret.pattern, SECRET_NAME_PATTERN.source);
  assert.equal(properties.credential.properties.role.pattern, CREDENTIAL_PATTERN.source);
  assert.equal(properties.resets.properties.window.pattern, WINDOW_PATTERN.source);
  assert.deepEqual(properties.fallback.properties.reason.enum, FALLBACK_REASONS);
  assert.equal(properties.models.maxItems, MAX_MODELS);
  assert.equal(properties.turns.maximum, COUNT_MAX);
  assert.equal(properties.maxTurns.maximum, COUNT_MAX);
});

test("past six digits of turns the record leaves the count out", async () => {
  const file = writeExecutionFile([successResult({ num_turns: 1000000 })]);
  const { notices } = await runOutcome({
    outcome: "success",
    executionFile: file,
    laneId: "pr-review",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
  });
  assert.doesNotMatch(notices[0], /1000000/u);
  assert.equal("turns" in readRecord(notices[0]), false);
});

test("with 45 long model ids the record still ends inside the runner's 4,096-character cut", async () => {
  const models = Object.fromEntries(
    Array.from({ length: 45 }, (_, i) => [`${"m".repeat(98)}${String(i).padStart(2, "0")}`, {}]),
  );
  const credential = `${"R".repeat(76)}_CLAUDE_CODE_OAUTH_TOKEN`;
  const file = writeExecutionFile([
    limitEvent(),
    failedResult({
      subtype: "x".repeat(5000),
      num_turns: 999999,
      api_error_status: 429,
      modelUsage: models,
    }),
  ]);
  const { errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    lane: "Claude security review",
    laneId: "pr-review-security",
    credential,
    maxTurns: "999999",
  });
  assert.equal(errors.length, 1);
  assert.doesNotMatch(errors[0], LEGACY_TOKEN);
  const cut = errors[0].slice(0, 4096);
  const record = readRecord(cut);
  assert.notEqual(record, null);
  assert.equal(record.credential.secret, credential);
  assert.equal(record.class, "rate-limit");
});

test("the schema accepts a record with every run-context field and rejects value-shaped credentials and free text", () => {
  const full = {
    ...reviewLimitExample,
    durationMs: 61234,
    runId: 18234567890,
    runAttempt: 2,
    traceId: "0123456789abcdef0123456789abcdef",
    spanId: "0123456789abcdef",
    githubCalls: {
      githubToken: { requests: 14, graphql: 3, notModified: 2 },
      lanesApp: { requests: 5, graphql: 0, notModified: 0 },
    },
  };
  assert.deepEqual(schemaErrors(schema, full), []);
  const secret = (value) => ({ ...full, credential: { secret: value, kind: "oauth-token" } });
  for (const bad of [
    secret("sk-ant-oat01-AbCdEf0123456789"),
    secret("SK_ANT_OAT01_ABCDEF0123456789"),
    secret("ABCDEF0123456789ABCDEF0123456789"),
    secret("GITHUB_TOKEN"),
    secret("CLAUDE_API_KEY"),
    { ...full, class: "Rate limit hit, retry later" },
    { ...full, class: "rate_limit" },
    { ...full, class: "made-up-class" },
    { ...full, fallback: { reason: "the key ran out of credit" } },
    { ...full, outcome: "it failed" },
    { ...full, traceId: "not-a-trace-id" },
    { ...full, spanId: "0123456789ABCDEF" },
    { ...full, durationMs: -1 },
    { ...full, runAttempt: 0 },
    { ...full, githubCalls: { githubToken: { requests: 1, graphql: 0 } } },
    { ...full, githubCalls: { lanesApp: { requests: "5", graphql: 0, notModified: 0 } } },
  ]) {
    assert.notDeepEqual(schemaErrors(schema, bad), [], JSON.stringify(bad));
  }
});

test("every class the classifier, the lane runner, and the review lanes produce is in the closed enum", () => {
  for (const known of [
    "auth",
    "credit-stop",
    "credential-stop",
    "rate-limit",
    "overloaded",
    "max-turns",
    "timeout",
    "install-failed",
    "no-execution",
    "sandbox-unavailable",
    "skipped-validation",
    "incomplete",
    "review-unposted",
    "shell-failed",
    "no-credential",
    "no-outcome",
    "other",
  ]) {
    assert.ok(schema.properties.class.enum.includes(known), known);
  }
});

test("a caller class outside the closed enum is other in the record and unchanged in the sentence and output", async () => {
  const { errors, outputs } = await runOutcome({
    outcome: "failure",
    executionFile: "",
    laneId: "pr-review",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    knownFailureClass: "brand-new-class",
  });
  assert.match(errors[0], /exited with: failure, brand-new-class \(/u);
  assert.equal(outputs.failure_class, "brand-new-class");
  const record = readRecord(errors[0]);
  assert.equal(record.class, "other");
  assert.deepEqual(schemaErrors(schema, record), []);
});

test("a credential name that is not a Claude secret name writes no record", async () => {
  for (const credential of ["ABCDEF0123456789ABCDEF", "GITHUB_TOKEN"]) {
    const { notices, warnings } = await runOutcome({
      outcome: "success",
      executionFile: writeExecutionFile([successResult({ num_turns: 1 })]),
      laneId: "pr-review",
      credential,
    });
    assert.equal(notices[0].includes(MARKER), false, credential);
    assert.match(warnings[0], /credential/u, credential);
  }
});

test("with every field at its longest the record stays within 1,024 characters and validates", async () => {
  const budgetDir = path.join(temporaryDirectory, "api-budget-max");
  fs.mkdirSync(budgetDir, { recursive: true });
  const lines = `${"200 5000 4990 10 1792645200 graphql\n".repeat(50)}${"304 5000 4990 10 1792645200 core\n".repeat(50)}`;
  fs.writeFileSync(path.join(budgetDir, "github-token"), lines);
  fs.writeFileSync(path.join(budgetDir, "lanes-app"), lines);
  const models = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [`${"m".repeat(99)}${i}`, {}]),
  );
  const credential = `${"R".repeat(84)}_CLAUDE_API_KEY`;
  const file = writeExecutionFile([
    limitEvent({ rateLimitType: "seven_day_sonnet" }),
    failedResult({
      num_turns: 999999,
      duration_ms: 9007199254740991,
      total_cost_usd: 123456.123456789,
      result: `API Error: 429 {"type":"error","error":{"type":"rate_limit_error","details":{"error_code":"${"e".repeat(64)}"}},"request_id":"req_${"A".repeat(64)}"}`,
      usage: { input_tokens: 0, output_tokens: 0 },
      api_error_status: 429,
      modelUsage: models,
    }),
  ]);
  const { errors, notices } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    laneId: `l${"a".repeat(63)}`,
    credential,
    maxTurns: "999999",
    fallbackReason: "limit-stop",
    handoff: "true",
    runId: "9007199254740991",
    runAttempt: "9999",
    jobId: `j${"b".repeat(99)}`,
    apiBudgetDir: budgetDir,
  });
  const record = readRecord([...errors, ...notices][0]);
  assert.ok(JSON.stringify(record).length <= 1024, String(JSON.stringify(record).length));
  assert.deepEqual(schemaErrors(schema, record), []);
  assert.ok("traceId" in record && "spanId" in record && "durationMs" in record);
});
