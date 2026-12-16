"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
const { reportLaneOutcome } = require("./report.cjs");

const steps = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"),
).runs.steps;
const stage = steps.find((step) => step.id === "messages");
const outcome = steps.find((step) => step.id === "outcome");
const expr = (text) => `\${{ ${text} }}`;

const STREAM_JSON = [
  { type: "system", subtype: "init", model: "claude-opus-5-5" },
  {
    type: "assistant",
    message: { content: [{ type: "text", text: "reviewed" }] },
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 4,
    duration_ms: 1200,
    total_cost_usd: 0.25,
    modelUsage: { "claude-opus-5-5": { inputTokens: 10 } },
  },
]
  .map((message) => JSON.stringify(message))
  .join("\n");
const RUN_RESULT = JSON.stringify({ schemaVersion: 1, outcome: "success" });

function workspace() {
  const dir = makeTemporaryDirectory("messages-file-");
  const messagesFile = path.join(dir, "transcript.jsonl");
  const executionFile = path.join(dir, "run-result.v1.json");
  fs.writeFileSync(messagesFile, `${STREAM_JSON}\n`);
  fs.writeFileSync(executionFile, RUN_RESULT);
  return { dir, messagesFile, executionFile };
}

function stageMessages(dir, messagesFile) {
  if (messagesFile === "") return {};
  const output = path.join(dir, "github-output");
  fs.writeFileSync(output, "");
  const literal = (name) => {
    assert.doesNotMatch(stage.env[name], /\$\{\{/u, `${name} is a literal`);
    return stage.env[name];
  };
  const result = spawnSync("bash", ["-c", stage.run], {
    env: {
      PATH: process.env.PATH,
      GITHUB_ACTION_PATH: __dirname,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: dir,
      EXECUTION_FILE: messagesFile,
      TRANSCRIPT_FORMAT: literal("TRANSCRIPT_FORMAT"),
      JOB_ID: literal("JOB_ID"),
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return Object.fromEntries(
    fs
      .readFileSync(output, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  );
}

function recordFor({ messagesFile, executionFile, dir }) {
  const staged = stageMessages(dir, messagesFile);
  const notices = [];
  const outputs = {};
  reportLaneOutcome({
    core: {
      setOutput: (key, value) => (outputs[key] = value),
      notice: (message) => notices.push(message),
      warning: (message) => assert.fail(`warning: ${message}`),
      error: (message) => assert.fail(`error: ${message}`),
      info: () => {},
      setFailed: (message) => assert.fail(`failed: ${message}`),
    },
    env: {
      LANE_OUTCOME: "success",
      EXECUTION_FILE: staged.file || executionFile,
      LANE_NAME: "Claude review",
      LANE_ID: "code-review",
      CREDENTIAL: "REVIEWS_CLAUDE_CODE_OAUTH_TOKEN",
      MAX_TURNS: "30",
      RUN_ID: "7",
      RUN_ATTEMPT: "1",
      JOB_ID: "run-agent",
    },
  });
  assert.equal(notices.length, 1, "a success writes one notice");
  return { record: JSON.parse(outputs.record), outputs };
}

test("the action stages the job's LANE_MESSAGES_FILE before the outcome step and reads the staged messages in place of execution-file", () => {
  assert.ok(stage, "the staging step exists");
  assert.ok(
    steps.indexOf(stage) < steps.indexOf(outcome),
    "staging runs before the outcome step",
  );
  assert.equal(stage.if, "env.LANE_MESSAGES_FILE != ''");
  assert.equal(stage["continue-on-error"], true);
  assert.equal(stage.env.EXECUTION_FILE, expr("env.LANE_MESSAGES_FILE"));
  assert.equal(
    outcome.env.EXECUTION_FILE,
    expr("steps.messages.outputs.file || inputs.execution-file"),
  );
});

test("a stream-json messages file gives the record the result message's turns, duration, cost and models", () => {
  const { record, outputs } = recordFor(workspace());
  assert.equal(record.turns, 4);
  assert.equal(record.durationMs, 1200);
  assert.equal(record.costUsd, 0.25);
  assert.deepEqual(record.models, ["claude-opus-5-5"]);
  assert.equal(outputs.duration_ms, "1200");
  assert.equal(outputs.cost_usd, "0.25");
});

test("with no messages file, or one that is missing, the record reads execution-file, which holds no messages", () => {
  const { dir, executionFile } = workspace();
  for (const messagesFile of ["", path.join(dir, "never-written.jsonl")]) {
    const { record, outputs } = recordFor({ dir, messagesFile, executionFile });
    assert.equal(record.outcome, "success", messagesFile);
    assert.equal(Object.hasOwn(record, "turns"), false, messagesFile);
    assert.equal(Object.hasOwn(record, "costUsd"), false, messagesFile);
    assert.equal(outputs.duration_ms, undefined, messagesFile);
  }
});
