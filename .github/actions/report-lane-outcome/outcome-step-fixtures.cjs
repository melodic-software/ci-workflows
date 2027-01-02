"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

const outcomeScript = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"),
).runs.steps.find((step) => step.id === "outcome").with.script;
assert.ok(outcomeScript, "the outcome step must carry a literal script");

function writeExecutionFile(contents) {
  const file = path.join(makeTemporaryDirectory("outcome-"), "execution.json");
  fs.writeFileSync(file, JSON.stringify(contents));
  return file;
}

const successResult = (fields) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  ...fields,
});
const failedResult = (fields) => successResult({ is_error: true, ...fields });
const limitEvent = (info) => ({
  type: "rate_limit_event",
  rate_limit_info: {
    status: "rejected",
    resetsAt: 1792645200,
    rateLimitType: "five_hour",
    ...info,
  },
});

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
  const originalValues = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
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
    // Names github-script binds: https://github.com/actions/github-script/blob/main/src/main.ts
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
    const execute = new AsyncFunction(...Object.keys(bindings), outcomeScript);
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
  for (const { 0: token, index } of text.matchAll(/"(?:[^"\\]|\\.)*(?:"|$)|[{}]/gsu)) {
    if (token === "{") depth += 1;
    if (token === "}") depth -= 1;
    if (token === "}" && depth === 0) return JSON.parse(text.slice(0, index + 1));
  }
  return null;
}

const LEGACY_TOKEN =
  /(?<![\w-])(?:class|credential|fallback|turns|max-turns|models|resets|resets-window|error-type|error-code|request-id)=/u;

module.exports = {
  LEGACY_TOKEN,
  MARKER,
  failedResult,
  limitEvent,
  readRecord,
  runOutcome,
  successResult,
  writeExecutionFile,
};
