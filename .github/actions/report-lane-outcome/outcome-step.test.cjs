"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const {
  COUNT_MAX,
  CREDENTIAL_PATTERN,
  FAILURE_CLASSES,
  FALLBACK_REASONS,
  LANE_ID_PATTERN,
  laneReport,
  MAX_MODELS,
  runContext,
  SECRET_NAME_PATTERN,
  WINDOW_PATTERN,
} = require("./classify.cjs");

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

const actionSource = fs.readFileSync(
  path.join(__dirname, "action.yml"),
  "utf8",
);

function stepScript() {
  const marker = "        script: |\n";
  const start = actionSource.indexOf(marker);
  assert.notEqual(start, -1, "the outcome step must carry a literal script");
  const body = actionSource.slice(start + marker.length);
  return body
    .split("\n")
    .map((line) => {
      if (line.trim() === "") return "";
      assert.ok(
        line.startsWith(" ".repeat(10)),
        `script line lost the block indent: ${JSON.stringify(line)}`,
      );
      return line.slice(10);
    })
    .join("\n");
}

const temporaryDirectory = makeTemporaryDirectory("outcome-");

function writeExecutionFile(contents) {
  const file = path.join(temporaryDirectory, "execution.json");
  fs.writeFileSync(file, JSON.stringify(contents));
  return file;
}

async function runOutcome({
  outcome,
  executionFile,
  logFile = "",
  lane = "Claude review",
  startedAt = "",
  timeoutMinutes = "",
  credential = "",
  maxTurns = "",
  knownFailureClass = "",
  fallbackReason = "",
  laneId = "",
  handoff = "",
  requireCompletion = "",
  completion = "",
  completionClass = "",
  detectFailedShell = "",
  failedShellMinCalls = "",
  runId = "",
  runAttempt = "",
  jobId = "",
  apiBudgetDir = "",
  parentTraceparent = "",
}) {
  const stepEnv = {
    LANE_OUTCOME: outcome,
    EXECUTION_FILE: executionFile,
    LOG_FILE: logFile,
    LANE_NAME: lane,
    STEP_STARTED_AT: startedAt,
    STEP_TIMEOUT_MINUTES: timeoutMinutes,
    CREDENTIAL: credential,
    MAX_TURNS: maxTurns,
    KNOWN_FAILURE_CLASS: knownFailureClass,
    FALLBACK_REASON: fallbackReason,
    LANE_ID: laneId,
    HANDOFF: handoff,
    REQUIRE_COMPLETION: requireCompletion,
    COMPLETION: completion,
    COMPLETION_CLASS: completionClass,
    DETECT_FAILED_SHELL: detectFailedShell,
    FAILED_SHELL_MIN_CALLS: failedShellMinCalls,
    RUN_ID: runId,
    RUN_ATTEMPT: runAttempt,
    JOB_ID: jobId,
    PARENT_TRACEPARENT: parentTraceparent,
    API_BUDGET_DIR: apiBudgetDir,
    ACTION_PATH: __dirname,
  };
  const keys = Object.keys(stepEnv);
  const originalValues = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, stepEnv);
  const outputs = {};
  const errors = [];
  const warnings = [];
  const failed = [];
  const infos = [];
  const notices = [];
  try {
    const core = {
      setOutput: (key, value) => (outputs[key] = value),
      error: (message) => errors.push(message),
      warning: (message) => warnings.push(message),
      info: (message) => infos.push(message),
      notice: (message) => notices.push(message),
      setFailed: (message) => failed.push(message),
    };
    // Every name actions/github-script binds as a parameter, so a redeclared one throws here as on the runner:
    // https://github.com/actions/github-script/blob/main/src/main.ts
    const bindings = {
      require,
      __original_require__: require,
      github: {},
      octokit: {},
      getOctokit: () => ({}),
      context: {},
      core,
      exec: {},
      glob: {},
      io: {},
      process,
    };
    const execute = new AsyncFunction(...Object.keys(bindings), stepScript());
    await execute(...Object.values(bindings));
    return { outputs, errors, warnings, failed, infos, notices };
  } finally {
    for (const key of keys) {
      if (originalValues[key] === undefined) delete process.env[key];
      else process.env[key] = originalValues[key];
    }
  }
}

const MARKER = "lane-outcome ";

function readRecord(message) {
  const start = message.indexOf(MARKER);
  if (start === -1) return null;
  const text = message.slice(start + MARKER.length);
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (character === "\\") index += 1;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) {
      return JSON.parse(text.slice(0, index + 1));
    }
  }
  return null;
}

const LEGACY_TOKEN =
  /(?<![\w-])(?:class|credential|fallback|turns|max-turns|models|resets|resets-window|error-type|error-code|request-id)=/u;

test("a success with execution evidence is a review that ran", async () => {
  const file = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 12 },
  ]);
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
  for (const executionFile of [
    "",
    path.join(temporaryDirectory, "never-written.json"),
  ]) {
    const { outputs, errors, warnings } = await runOutcome({
      outcome: "success",
      executionFile,
    });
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
  const file = writeExecutionFile([
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      api_error_status: 401,
    },
  ]);
  const { outputs, errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
  });
  assert.equal(outputs.review_failed, "true");
  assert.equal(outputs.review_ran, "false");
  assert.equal(outputs.failure_class, "auth");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^Claude review exited with: failure, auth \(/u);
  assert.doesNotMatch(errors[0], LEGACY_TOKEN);
});

test("a caller's known failure class wins over reclassifying the file", async () => {
  const file = writeExecutionFile([
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      api_error_status: 401,
    },
  ]);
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
  const file = writeExecutionFile([
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      api_error_status: 429,
    },
  ]);
  const { outputs, errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
  });
  assert.equal(outputs.review_failed, "true");
  assert.equal(outputs.failure_class, "rate-limit");
  assert.equal(errors.length, 1);
  assert.match(
    errors[0],
    /^AI review skipped: usage limit reached; re-run after it resets/u,
  );
  assert.match(
    errors[0],
    /\(Claude review exited with: failure, rate-limit\)\. /u,
  );
});

test("a usage limit on a lane that is not a review names the lane", async () => {
  const file = writeExecutionFile([
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      api_error_status: 429,
    },
  ]);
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
  const { outputs } = await runOutcome({
    outcome: "failure",
    executionFile: "",
  });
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
    assert.equal(
      outputs.failure_class,
      "no-execution",
      `${startedAt}/${timeoutMinutes}`,
    );
  }
});

test("a limit stop puts resets, credential, turns, max-turns and models on the record", async () => {
  const file = writeExecutionFile([
    {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: 1767225600,
        rateLimitType: "five_hour",
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 3,
      api_error_status: 429,
      modelUsage: { "claude-sonnet-5": {} },
    },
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
  assert.deepEqual(record.resets, {
    at: "2026-01-01T00:00:00Z",
    window: "five_hour",
  });
  assert.equal(record.credential.secret, "CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(record.turns, 3);
  assert.equal(record.maxTurns, 30);
  assert.deepEqual(record.models, ["claude-sonnet-5"]);
  assert.doesNotMatch(errors[0], LEGACY_TOKEN);
  assert.equal(outputs.resets_at, "2026-01-01T00:00:00Z");
});

test("a non-limit failure carries the record but no resets", async () => {
  const file = writeExecutionFile([
    {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", resetsAt: 1767225600 },
    },
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      api_error_status: 401,
    },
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
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 11,
      modelUsage: { "claude-sonnet-5": {}, "claude-haiku-5": {} },
    },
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

test("a run that finished past its turn cap reads as max-turns with its turns and cap", async () => {
  const file = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 16 },
  ]);
  const { outputs, errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    lane: "Claude intake triage",
    maxTurns: "15",
    credential: "AUTOMATIONS_CLAUDE_API_KEY",
    laneId: "intake-triage",
  });
  assert.equal(outputs.failure_class, "max-turns");
  assert.equal(outputs.review_failed, "true");
  assert.equal(errors.length, 1);
  const record = readRecord(errors[0]);
  assert.equal(record.class, "max-turns");
  assert.equal(record.turns, 16);
  assert.equal(record.maxTurns, 15);
  assert.match(errors[0], /^Claude intake triage stopped: turn budget used /u);
  assert.doesNotMatch(errors[0], /infrastructure error/u);
});

test("a run that used every turn reads as a sizing stop, not an infrastructure error", async () => {
  const file = writeExecutionFile([
    {
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      num_turns: 76,
    },
  ]);
  const { outputs, errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    lane: "work-resolve-issue",
    maxTurns: "75",
  });
  assert.equal(outputs.failure_class, "max-turns");
  assert.equal(errors.length, 1);
  assert.match(
    errors[0],
    /^work-resolve-issue stopped: turn budget used \(work-resolve-issue exited with: failure, max-turns\); the work is too big for one run, split it\. /u,
  );
  assert.doesNotMatch(errors[0], /infrastructure error/u);
});

test("a credential stop reads as withheld output to inspect, not an infrastructure error", async () => {
  const file = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 3 },
  ]);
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
    {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 3,
    },
  ]);
  const { errors } = await runOutcome({
    outcome: "failure",
    executionFile: file,
    maxTurns: "30",
  });
  assert.match(errors[0], /\(infrastructure error, not a code-quality signal/u);
  assert.doesNotMatch(errors[0], /max-turns exhaustion/u);
});

test("a fallback reason rides beside the credential on the notice's and the error's record", async () => {
  const succeeded = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 5 },
  ]);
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
  assert.equal(
    okRecord.credential.secret,
    "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN",
  );
  assert.deepEqual(okRecord.fallback, { reason: "credit-stop" });
  assert.equal(okRecord.turns, 5);
  const authFailed = writeExecutionFile([
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      api_error_status: 401,
    },
  ]);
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
  const succeeded = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 2 },
  ]);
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
  const file = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 5 },
  ]);
  for (const outcome of ["success", "failure"]) {
    for (const fallbackReason of ["Auth", "Credit-Stop", " credit-stop"]) {
      const run = await runOutcome({
        outcome,
        executionFile: file,
        fallbackReason,
      });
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

test("a 403 the launcher stopped is recorded with its error type, code and request id", async () => {
  const file = writeExecutionFile([
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      api_error_status: 403,
      result:
        'API Error: 403 {"type":"error","error":{"type":"permission_error",' +
        '"message":"not permitted","details":{"error_code":"workspace_access_denied"}},' +
        '"request_id":"req_fake0000000000000000"}',
      usage: { input_tokens: 0, output_tokens: 0 },
    },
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
  ...fs
    .readFileSync(
      path.join(__dirname, "..", "..", "..", "docs", "lane-outcome.md"),
      "utf8",
    )
    .matchAll(/^```json\n([\s\S]*?)^```$/gmu),
].flatMap(([, block]) => {
  try {
    return [JSON.parse(block)];
  } catch {
    return block
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
  }
});
const [
  keyLegExample,
  subscriptionLegExample,
  reviewLimitExample,
  fallbackLegExample,
] = contractExamples;

const schema = JSON.parse(
  fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "..",
      "..",
      "schemas",
      "lane-outcome.v1.schema.json",
    ),
    "utf8",
  ),
);

const ANNOTATIONS = new Set(["$schema", "$id", "title", "description"]);
function schemaErrors(node, value, at = "$") {
  const errors = [];
  const typeOf = (v) =>
    v === null
      ? "null"
      : Array.isArray(v)
        ? "array"
        : Number.isInteger(v)
          ? "integer"
          : typeof v;
  for (const [keyword, rule] of Object.entries(node)) {
    if (
      ANNOTATIONS.has(keyword) ||
      keyword === "$defs" ||
      keyword === "then" ||
      keyword === "else"
    ) {
      continue;
    }
    const isObject = typeOf(value) === "object";
    switch (keyword) {
      case "type": {
        const actual = typeOf(value);
        const allowed = [rule].flat();
        if (
          !allowed.includes(actual) &&
          !(actual === "integer" && allowed.includes("number"))
        ) {
          errors.push(`${at}: type ${actual}`);
        }
        break;
      }
      case "$ref": {
        const name = /^#\/\$defs\/(\w+)$/u.exec(rule)?.[1];
        assert.ok(name && schema.$defs[name], `unsupported $ref ${rule}`);
        errors.push(...schemaErrors(schema.$defs[name], value, at));
        break;
      }
      case "const":
        if (value !== rule) errors.push(`${at}: not ${rule}`);
        break;
      case "enum":
        if (!rule.includes(value)) errors.push(`${at}: ${value} not in enum`);
        break;
      case "pattern":
        if (typeof value === "string" && !new RegExp(rule, "u").test(value)) {
          errors.push(`${at}: ${value} does not match ${rule}`);
        }
        break;
      case "minimum":
        if (typeof value === "number" && value < rule)
          errors.push(`${at}: < ${rule}`);
        break;
      case "maximum":
        if (typeof value === "number" && value > rule)
          errors.push(`${at}: > ${rule}`);
        break;
      case "maxItems":
        if (Array.isArray(value) && value.length > rule)
          errors.push(`${at}: > ${rule} items`);
        break;
      case "items":
        if (Array.isArray(value)) {
          value.forEach((item, i) => {
            errors.push(...schemaErrors(rule, item, `${at}[${i}]`));
          });
        }
        break;
      case "required":
        if (isObject) {
          for (const name of rule) {
            if (!(name in value)) errors.push(`${at}: missing ${name}`);
          }
        }
        break;
      case "additionalProperties":
        assert.equal(
          rule,
          true,
          "only additionalProperties: true is supported",
        );
        break;
      case "properties":
        if (isObject) {
          for (const [name, child] of Object.entries(rule)) {
            if (name in value)
              errors.push(...schemaErrors(child, value[name], `${at}.${name}`));
          }
        }
        break;
      case "if": {
        const branch =
          schemaErrors(rule, value, at).length === 0 ? node.then : node.else;
        if (branch) errors.push(...schemaErrors(branch, value, at));
        break;
      }
      default:
        throw new Error(`unsupported schema keyword ${keyword} at ${at}`);
    }
  }
  return errors;
}

test("the schema accepts the contract's four examples and rejects malformed records", () => {
  assert.equal(contractExamples.length, 4);
  for (const example of contractExamples) {
    assert.deepEqual(
      schemaErrors(schema, example),
      [],
      JSON.stringify(example),
    );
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
    {
      ...good,
      credential: { secret: "CLAUDE_CODE_OAUTH_TOKEN", kind: "token" },
    },
    { ...good, credential: { secret: "lower_case", kind: "oauth-token" } },
    { ...good, fallback: { reason: "Auth" } },
    { ...good, turns: -1 },
    { ...good, costUsd: -1 },
    { ...good, costUsd: "0.25" },
    { ...good, models: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] },
    { ...good, usage: { input: -1 } },
    { ...good, usage: { cacheRead: 1.5 } },
    {
      ...good,
      windows: { five_hour: { utilization: 1.2, status: "allowed" } },
    },
    { ...good, windows: { seven_day: { status: "ok" } } },
    { ...good, windows: { overage: { utilization: 0.5 } } },
    {
      ...good,
      windows: { five_hour: { resetsAt: "soon", status: "allowed" } },
    },
  ]) {
    assert.notDeepEqual(schemaErrors(schema, bad), [], JSON.stringify(bad));
  }
});

test("with a lane id and a credential, every message carries one record that validates", async () => {
  const succeeded = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 4 },
  ]);
  const runs = [
    { outcome: "success", executionFile: succeeded },
    {
      outcome: "success",
      executionFile: succeeded,
      requireCompletion: "true",
      completion: "no summary",
    },
    { outcome: "success", executionFile: "" },
    {
      outcome: "skipped",
      executionFile: "",
      knownFailureClass: "sandbox-unavailable",
    },
    {
      outcome: "failure",
      executionFile: writeExecutionFile([
        {
          type: "result",
          subtype: "success",
          is_error: true,
          num_turns: 1,
          api_error_status: 429,
        },
      ]),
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
    assert.equal(
      messages[0].includes(`${MARKER}${outputs.record}`),
      true,
      label,
    );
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
    [
      "success",
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 4,
        total_cost_usd: 0.5,
      },
    ],
    [
      "failure",
      {
        type: "result",
        subtype: "success",
        is_error: true,
        num_turns: 1,
        api_error_status: 429,
        total_cost_usd: 0,
      },
    ],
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
    {
      type: "result",
      subtype: "x".repeat(5000),
      is_error: true,
      num_turns: 2,
      api_error_status: 401,
    },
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
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 5,
      modelUsage: { "claude-sonnet-5": {} },
    },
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
  const file = writeExecutionFile([
    {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: 1792645200,
        rateLimitType: "five_hour",
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 429,
    },
  ]);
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
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      result:
        'API Error: 402 {"type":"error","error":{"type":"billing_error",' +
        '"message":"Your credit balance is too low"},"request_id":"req_fake0000000000000000"}',
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: { "claude-sonnet-5": {} },
    },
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
  const succeeded = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 1 },
  ]);
  const startedLongAgo = String(Math.floor(Date.now() / 1000) - 700);
  for (const [run, expected] of [
    [{ outcome: "success", executionFile: succeeded }, ["success", undefined]],
    [{ outcome: "success", executionFile: "" }, ["skip", "skipped-validation"]],
    [
      {
        outcome: "success",
        executionFile: succeeded,
        requireCompletion: "true",
      },
      ["failure", "incomplete"],
    ],
    [
      { outcome: "cancelled", executionFile: "" },
      ["cancellation", "no-execution"],
    ],
    [
      {
        outcome: "skipped",
        executionFile: "",
        knownFailureClass: "sandbox-unavailable",
      },
      ["skip", "sandbox-unavailable"],
    ],
    [
      {
        outcome: "failure",
        executionFile: succeeded,
        knownFailureClass: "credential-stop",
      },
      ["failure", "credential-stop"],
    ],
    [
      {
        outcome: "failure",
        executionFile: "",
        startedAt: startedLongAgo,
        timeoutMinutes: "11",
      },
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
    assert.deepEqual(
      [record.outcome, record.class],
      expected,
      JSON.stringify(run),
    );
  }
});

const shellRun = (ids, ok = []) =>
  writeExecutionFile([
    ...ids.flatMap((id) => [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id,
              name: "Bash",
              input: { command: "gh pr diff 7" },
            },
          ],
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
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 3,
      permission_denials: [],
    },
  ]);

test("with detect-failed-shell, a green run whose three allowed Bash calls all failed stays a success, flagged by a warning and the record", async () => {
  const executionFile = shellRun(["b1", "b2", "b3"]);
  const off = await runOutcome({ outcome: "success", executionFile });
  assert.equal(
    off.outputs.review_ran,
    "true",
    "without the input the plain success rule holds",
  );
  assert.deepEqual(off.errors, []);
  assert.deepEqual(off.warnings, [], "without the input nothing is flagged");

  const { outputs, errors, warnings, notices, failed } = await runOutcome({
    outcome: "success",
    executionFile,
    detectFailedShell: "true",
    laneId: "pr-review-security",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
  });
  assert.equal(
    outputs.review_failed,
    "false",
    "a shell-failed run does not fail the lane",
  );
  assert.equal(
    outputs.review_ran,
    "true",
    "a shell-failed run concludes as the success it was",
  );
  assert.equal(
    outputs.failure_class,
    undefined,
    "a shell-failed run carries no failure class",
  );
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
  assert.match(
    lowered.warnings[0],
    /^Claude review completed, shell-failed: /u,
  );
  for (const bad of ["0", "two", "-1"]) {
    const { failed, outputs } = await runOutcome({
      outcome: "success",
      executionFile: one,
      detectFailedShell: "true",
      failedShellMinCalls: bad,
    });
    assert.deepEqual(
      failed,
      ["failed-shell-min-calls must be a whole number from 1."],
      bad,
    );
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

const unpostedRun = () =>
  writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 61 },
  ]);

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
  assert.match(
    errors[0],
    /^Claude review concluded: success, review-unposted, /u,
  );
  assert.match(
    errors[0],
    /no completed review was found: the leg wrote no structured output\./u,
  );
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
    assert.match(
      errors[0],
      /^Claude review concluded: success, incomplete, /u,
      completionClass,
    );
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
  assert.deepEqual(failed, [
    "completion-class must be empty, incomplete or review-unposted.",
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(outputs, {});
});

test("a caller that sets lane-id but cannot get a record gets the sentence alone and a warning naming what is missing", async () => {
  const file = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 3 },
  ]);
  for (const [inputs, missing] of [
    [
      { laneId: "Pr Review", credential: "CLAUDE_CODE_OAUTH_TOKEN" },
      /\blane-id is empty or invalid\./u,
    ],
    [{ laneId: "pr-review" }, /\bcredential is empty or invalid\./u],
    [
      { laneId: "pr-review", credential: "CLAUDE_API_KEY" },
      /\bcredential is empty or invalid\./u,
    ],
    [
      { laneId: "Pr Review" },
      /\blane-id and credential are empty or invalid\./u,
    ],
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
    assert.doesNotMatch(
      warnings[0],
      /class=|credential=|lane-outcome /u,
      label,
    );
  }
});

test("a caller with no lane-id, credential-only or neither, gets the sentence alone and no warning", async () => {
  const file = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 3 },
  ]);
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
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 4,
      modelUsage: { "claude-sonnet-5": {} },
    },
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
  assert.equal(
    properties.credential.properties.secret.pattern,
    SECRET_NAME_PATTERN.source,
  );
  assert.equal(
    properties.credential.properties.role.pattern,
    CREDENTIAL_PATTERN.source,
  );
  assert.equal(
    properties.resets.properties.window.pattern,
    WINDOW_PATTERN.source,
  );
  assert.deepEqual(
    properties.fallback.properties.reason.enum,
    FALLBACK_REASONS,
  );
  assert.equal(properties.models.maxItems, MAX_MODELS);
  assert.equal(properties.turns.maximum, COUNT_MAX);
  assert.equal(properties.maxTurns.maximum, COUNT_MAX);
});

const MAIN_OUTPUT = {
  success: {
    outputs: {
      review_failed: "false",
      review_ran: "true",
    },
    errors: [],
    warnings: [],
    notices: [
      "Claude review completed. Findings (if any) are in the PR comments.",
    ],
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
    outputs: {
      review_failed: "false",
      review_ran: "true",
    },
    errors: [],
    warnings: [],
    notices: [
      "Claude review completed. Findings (if any) are in the PR comments.",
    ],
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
  const files = {};
  const pinFile = (name, contents) => {
    files[name] = path.join(temporaryDirectory, `pin-${name}.json`);
    fs.writeFileSync(files[name], JSON.stringify(contents));
    return files[name];
  };
  pinFile("ok", [
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 4,
      modelUsage: { "claude-sonnet-5": {} },
    },
  ]);
  pinFile("creditStop", [
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      result: creditStopText,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: { "claude-sonnet-5": {} },
    },
  ]);
  pinFile("denied", [
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      api_error_status: 403,
      result:
        'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"x","details":{"error_code":"abc_def"}},"request_id":"req_abcdefgh12"}',
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  ]);
  pinFile("limited", [
    {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: 1792645200,
        rateLimitType: "five_hour",
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 429,
    },
  ]);
  pinFile("manyTurns", [
    { type: "result", subtype: "success", is_error: false, num_turns: 1000000 },
  ]);
  const key = "AUTOMATIONS_CLAUDE_API_KEY";
  const token = "CLAUDE_CODE_OAUTH_TOKEN";
  const cases = {
    success: {
      outcome: "success",
      executionFile: files.ok,
      credential: token,
      maxTurns: "30",
    },
    "validation skip": {
      outcome: "success",
      executionFile: "",
      credential: token,
    },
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
    "1,000,000 turns": {
      outcome: "success",
      executionFile: files.manyTurns,
      credential: token,
    },
    denied: {
      outcome: "failure",
      executionFile: files.denied,
      credential: key,
    },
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
    const { outputs, errors, warnings, notices, failed } =
      await runOutcome(inputs);
    assert.deepEqual(
      { outputs, errors, warnings, notices, failed },
      MAIN_OUTPUT[name],
      name,
    );
  }
});

test("past six digits of turns the record leaves the count out", async () => {
  const file = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 1000000 },
  ]);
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
    Array.from({ length: 45 }, (_, i) => [
      `${"m".repeat(98)}${String(i).padStart(2, "0")}`,
      {},
    ]),
  );
  const credential = `${"R".repeat(76)}_CLAUDE_CODE_OAUTH_TOKEN`;
  const file = writeExecutionFile([
    {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: 1792645200,
        rateLimitType: "five_hour",
      },
    },
    {
      type: "result",
      subtype: "x".repeat(5000),
      is_error: true,
      num_turns: 999999,
      api_error_status: 429,
      modelUsage: models,
    },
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

test('a failing key leg that did not hand off stays an error; only handoff "true" makes it a notice', async () => {
  const file = writeExecutionFile([
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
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
    assert.equal(
      "handoff" in readRecord(errors[0]),
      false,
      JSON.stringify(handoff),
    );
  }
  const handedOff = await leg("true");
  assert.equal(handedOff.errors.length, 0);
  assert.equal(readRecord(handedOff.notices[0]).handoff, true);
});

test("a handoff from a caller with lane-id is a notice even when no record can be written", async () => {
  const file = writeExecutionFile([
    {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: 1792645200,
        rateLimitType: "five_hour",
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 429,
    },
  ]);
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

test("with log-file the record carries the leg's token usage and windows from that log alone", async () => {
  const executionFile = writeExecutionFile([
    {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        rateLimitType: "seven_day",
        utilization: 0.1,
        resetsAt: 1767225600,
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 4,
      usage: { input_tokens: 999 },
    },
  ]);
  const logFile = path.join(temporaryDirectory, "run-claude-cli-log.jsonl");
  fs.writeFileSync(
    logFile,
    `${JSON.stringify({
      usage: {
        input_tokens: 12,
        output_tokens: 340,
        cache_read_input_tokens: 1_200_000,
        cache_creation_input_tokens: 0,
      },
      rate_limits: {
        five_hour: {
          utilization: 0.75,
          resets_at: "2026-01-01T05:00:00Z",
          status: "allowed_warning",
        },
      },
    })}\n`,
  );
  const inputs = {
    outcome: "success",
    executionFile,
    lane: "Claude intake triage",
    laneId: "intake-triage",
    credential: "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN",
  };
  const { notices } = await runOutcome({ ...inputs, logFile });
  const record = readRecord(notices[0]);
  assert.deepEqual(record.usage, {
    input: 12,
    output: 340,
    cacheRead: 1_200_000,
    cacheCreation: 0,
  });
  assert.deepEqual(record.windows, {
    five_hour: {
      utilization: 0.75,
      resetsAt: "2026-01-01T05:00:00Z",
      status: "allowed_warning",
    },
  });
  assert.deepEqual(schemaErrors(schema, record), []);
  const without = readRecord((await runOutcome(inputs)).notices[0]);
  assert.equal("usage" in without || "windows" in without, false);
});

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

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
  const secret = (value) => ({
    ...full,
    credential: { secret: value, kind: "oauth-token" },
  });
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
    {
      ...full,
      githubCalls: { lanesApp: { requests: "5", graphql: 0, notModified: 0 } },
    },
  ]) {
    assert.notDeepEqual(schemaErrors(schema, bad), [], JSON.stringify(bad));
  }
});

test("every class the classifier, run-claude-cli and the review lanes produce is in the closed enum", () => {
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

test("the record carries run id, attempt, trace and span ids, duration and the job's GitHub calls", async () => {
  const budgetDir = path.join(temporaryDirectory, "api-budget");
  fs.mkdirSync(budgetDir, { recursive: true });
  fs.writeFileSync(
    path.join(budgetDir, "github-token"),
    [
      "200 5000 4990 10 1792645200 core",
      "304 5000 4990 10 1792645200 core",
      "200 5000 4980 20 1792645200 graphql",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(budgetDir, "lanes-app"),
    "201 5000 4999 1 1792645200 core\n",
  );
  const executionFile = writeExecutionFile([
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 4,
      duration_ms: 61234,
    },
  ]);
  const { notices } = await runOutcome({
    outcome: "success",
    executionFile,
    laneId: "pr-review",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    runId: "18234567890",
    runAttempt: "2",
    jobId: "review",
    apiBudgetDir: budgetDir,
  });
  const record = readRecord(notices[0]);
  assert.deepEqual(schemaErrors(schema, record), []);
  const traceId = sha256("lane-outcome:18234567890:2").slice(0, 32);
  assert.equal(record.durationMs, 61234);
  assert.equal(record.runId, 18234567890);
  assert.equal(record.runAttempt, 2);
  assert.equal(record.traceId, traceId);
  assert.equal(
    record.spanId,
    sha256(`${traceId}:review:pr-review:CLAUDE_CODE_OAUTH_TOKEN`).slice(0, 16),
  );
  assert.deepEqual(record.githubCalls, {
    githubToken: { requests: 2, graphql: 1, notModified: 1 },
    lanesApp: { requests: 1, graphql: 0, notModified: 0 },
  });
  assert.equal(notices[0].split(MARKER)[0].includes("18234567890"), false);
});

test("a run-context field is absent, not guessed, when its input is missing or out of shape", async () => {
  const executionFile = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 4 },
  ]);
  const base = {
    outcome: "success",
    executionFile,
    laneId: "pr-review",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
  };
  const fields = [
    "durationMs",
    "runId",
    "runAttempt",
    "traceId",
    "spanId",
    "githubCalls",
  ];
  const bare = readRecord((await runOutcome(base)).notices[0]);
  assert.deepEqual(
    fields.filter((field) => field in bare),
    [],
  );
  const noJob = readRecord(
    (
      await runOutcome({
        ...base,
        runId: "42",
        runAttempt: "1",
        apiBudgetDir: path.join(temporaryDirectory, "no-such-dir"),
      })
    ).notices[0],
  );
  assert.equal(noJob.traceId, sha256("lane-outcome:42:1").slice(0, 32));
  assert.equal("spanId" in noJob || "githubCalls" in noJob, false);
  const forged = readRecord(
    (
      await runOutcome({
        ...base,
        runId: "42; rm",
        runAttempt: "1",
        jobId: "review",
      })
    ).notices[0],
  );
  assert.equal(
    "runId" in forged || "traceId" in forged || "spanId" in forged,
    false,
  );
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
      executionFile: writeExecutionFile([
        { type: "result", subtype: "success", is_error: false, num_turns: 1 },
      ]),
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
    {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: 1792645200,
        rateLimitType: "seven_day_sonnet",
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 999999,
      duration_ms: 9007199254740991,
      total_cost_usd: 123456.123456789,
      result: `API Error: 429 {"type":"error","error":{"type":"rate_limit_error","details":{"error_code":"${"e".repeat(64)}"}},"request_id":"req_${"A".repeat(64)}"}`,
      usage: { input_tokens: 0, output_tokens: 0 },
      api_error_status: 429,
      modelUsage: models,
    },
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
  assert.ok(
    JSON.stringify(record).length <= 1024,
    String(JSON.stringify(record).length),
  );
  assert.deepEqual(schemaErrors(schema, record), []);
  assert.ok(
    "traceId" in record && "spanId" in record && "durationMs" in record,
  );
});

test("parent-traceparent preserves root traceId and sets parentSpanId on lane-outcome record", async () => {
  const file = writeExecutionFile([
    { type: "result", subtype: "success", is_error: false, num_turns: 4 },
  ]);
  const rootTraceId = "1234567890abcdef1234567890abcdef";
  const parentSpanId = "abcdef1234567890";
  const { notices } = await runOutcome({
    outcome: "success",
    executionFile: file,
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    laneId: "work-resolve",
    runId: "42",
    runAttempt: "1",
    jobId: "run-agent-leg",
    parentTraceparent: `00-${rootTraceId}-${parentSpanId}-01`,
  });
  const record = readRecord(notices[0]);
  assert.equal(record.traceId, rootTraceId);
  assert.equal(record.parentSpanId, parentSpanId);
  assert.match(record.spanId, /^[0-9a-f]{16}$/u);
});

test("the schema declares every field of a record that continues a parent trace, parentSpanId included", () => {
  const parentTraceparent = `00-${"c".repeat(32)}-${"d".repeat(16)}-01`;
  const { record } = laneReport(
    { turns: 3, durationMs: 10, costUsd: 0.5, models: ["claude-opus-5-5"] },
    {
      laneId: "code-review",
      outcome: "success",
      credential: "REVIEWS_CLAUDE_CODE_OAUTH_TOKEN",
      maxTurns: "30",
      context: runContext({
        runId: "7",
        runAttempt: "1",
        job: "run-agent",
        laneId: "code-review",
        credential: "REVIEWS_CLAUDE_CODE_OAUTH_TOKEN",
        parentTraceparent,
      }),
    },
  );
  assert.equal(record.traceId, "c".repeat(32));
  assert.equal(record.parentSpanId, "d".repeat(16));
  assert.deepEqual(schemaErrors(schema, record), []);
  const undeclared = Object.keys(record).filter(
    (field) => !Object.hasOwn(schema.properties, field),
  );
  assert.deepEqual(undeclared, []);
  assert.notDeepEqual(
    schemaErrors(schema.properties.parentSpanId, "D".repeat(16)),
    [],
  );
});
