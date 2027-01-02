"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  apiErrorFacts,
  executionUsageFromMessages,
  rateLimitWindows,
  readLegLog,
  readRunRecord,
} = require("./classify.cjs");
const {
  CANARY,
  DIAGNOSTIC,
  errorMessage,
  executionFile,
  temporaryDirectory,
  writeExecution,
} = require("./classify-fixtures.cjs");

const NEW_YEAR = 1767225600;
const windowEvent = (status, rateLimitType, utilization, resetsAt = NEW_YEAR) => ({
  type: "rate_limit_event",
  rate_limit_info: { status, resetsAt, rateLimitType, utilization },
});
const snakeWindowEvent = (status, rate_limit_type, utilization, resets_at = NEW_YEAR) => ({
  type: "rate_limit_event",
  rate_limit_info: { status, rate_limit_type, utilization, resets_at },
});
const rateLimitEvent = (status, resetsAt, rateLimitType = "five_hour") =>
  windowEvent(status, rateLimitType, undefined, resetsAt);

function record(contents) {
  return readRunRecord(writeExecution(contents));
}

test("the run record reads turns and modelUsage keys from the result message", () => {
  const { turns, models, resetsAt } = record([
    { type: "system", subtype: "init" },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 11,
      modelUsage: { "claude-sonnet-5": {}, "claude-haiku-5": {} },
      result: CANARY,
    },
  ]);
  assert.equal(turns, 11);
  assert.deepEqual(models, ["claude-sonnet-5", "claude-haiku-5"]);
  assert.equal(resetsAt, null);
});

test("the turns of a run are the sum over its result messages", () => {
  const turnsOf = (...turns) => record(turns.map((num_turns) => ({ type: "result", num_turns })));
  assert.equal(turnsOf(5, 0, 1).turns, 6);
  assert.equal(turnsOf(5).turns, 5);
  assert.equal(turnsOf(0).turns, 0);
  assert.equal(turnsOf(5, undefined, "1", -1, 1.5).turns, 5);
  assert.equal(turnsOf(undefined).turns, null);
  assert.equal(record([{ type: "system", subtype: "init" }]).turns, null);
});

test("the run record's costUsd is the result's total_cost_usd, a finite non-negative number", () => {
  assert.equal(record([{ type: "result", num_turns: 1, total_cost_usd: 0.25 }]).costUsd, 0.25);
  assert.equal(record([{ type: "result", num_turns: 1, total_cost_usd: 0 }]).costUsd, 0);
  for (const bad of [-1, "0.25", null, true, { usd: 1 }]) {
    assert.equal(record([{ type: "result", total_cost_usd: bad }]).costUsd, null, String(bad));
  }
  assert.equal(record([{ type: "result", num_turns: 1 }]).costUsd, null);
});

test("the tokens of a run are the sum of modelUsage, and of usage only without it", () => {
  const usage = { input_tokens: 38, output_tokens: 7, cache_read_input_tokens: 5 };
  const model = (input) => ({
    inputTokens: input,
    outputTokens: 20,
    cacheReadInputTokens: 300,
    cacheCreationInputTokens: 4000,
  });
  const usageOf = (result) => executionUsageFromMessages([{ type: "result", usage, ...result }]);
  assert.deepEqual(usageOf({ modelUsage: { a: model(1000), b: model(2) } }), {
    input: 1002,
    output: 40,
    cacheRead: 600,
    cacheCreation: 8000,
  });
  for (const modelUsage of [undefined, null, {}, { a: {} }, { a: null }, "a", { a: model(-1.5) }]) {
    const expected = modelUsage?.a?.outputTokens
      ? { output: 20, cacheRead: 300, cacheCreation: 4000 }
      : { input: 38, output: 7, cacheRead: 5 };
    assert.deepEqual(usageOf({ modelUsage }), expected, JSON.stringify(modelUsage));
  }
});

test("only calls that Claude Code executed count as started, under the older tool name too", () => {
  const call = (id, name) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input: { prompt: CANARY } }] },
  });
  const task = (subtype, tool_use_id, status) => ({ type: "system", subtype, tool_use_id, status });
  const { subagents, workflows } = record([
    { type: "system", subtype: "init" },
    call("a", "Task"),
    task("task_started", "a"),
    call("b", "Agent"),
    task("task_started", "b"),
    task("task_notification", "b", "failed"),
    call("refused", "Agent"),
    call("shell", "Bash"),
    task("task_started", "shell"),
    task("task_notification", "shell", "completed"),
    call("w", "Workflow"),
    task("task_started", "w"),
    task("task_notification", "w", "stopped"),
  ]);
  assert.deepEqual(subagents, { started: 2, completed: 0, failed: 1, stopped: 0 });
  assert.deepEqual(workflows, { started: 1, completed: 0, failed: 0, stopped: 1 });
});

test("a modelUsage key outside the model-id character set is dropped", () => {
  const { models } = record([
    {
      type: "result",
      num_turns: 1,
      modelUsage: { "claude-opus-5-5[1m]": {}, "evil key\n::error::x": {} },
    },
  ]);
  assert.deepEqual(models, ["claude-opus-5-5[1m]"]);
});

test("resets and its window come from the newest rejected rate_limit_event, in seconds or milliseconds", () => {
  const stopped = record([
    rateLimitEvent("rejected", NEW_YEAR, "seven_day"),
    rateLimitEvent("allowed_warning", NEW_YEAR + 3600),
    { type: "result", num_turns: 1, api_error_status: 429 },
  ]);
  assert.equal(stopped.resetsAt, "2026-01-01T00:00:00Z");
  assert.equal(stopped.resetsWindow, "seven_day");
  assert.equal(
    record([rateLimitEvent("rejected", NEW_YEAR * 1000)]).resetsAt,
    "2026-01-01T00:00:00Z",
  );
});

test("with no rejected event there is no reset, so the caller's fallback applies", () => {
  const unstopped = record([
    rateLimitEvent("allowed", NEW_YEAR),
    rateLimitEvent("allowed_warning", NEW_YEAR + 3600),
    { type: "result", num_turns: 1, api_error_status: 429 },
  ]);
  assert.equal(unstopped.resetsAt, null);
  assert.equal(unstopped.resetsWindow, null);
});

test("a window name outside the token character set is dropped, the reset kept", () => {
  const odd = record([rateLimitEvent("rejected", NEW_YEAR, "five hour\n")]);
  assert.equal(odd.resetsAt, "2026-01-01T00:00:00Z");
  assert.equal(odd.resetsWindow, null);
});

test("no rate_limit_event, a missing file or an unparsable one leaves the record empty", () => {
  const empty = {
    turns: null,
    durationMs: null,
    costUsd: null,
    models: [],
    subagents: null,
    workflows: null,
    resetsAt: null,
    resetsWindow: null,
    errorType: null,
    errorCode: null,
    requestId: null,
  };
  assert.deepEqual(record([{ type: "result", subtype: "success" }]), empty);
  fs.writeFileSync(executionFile, "not json");
  assert.deepEqual(readRunRecord(executionFile), empty);
  assert.deepEqual(readRunRecord(""), empty);
});

const PERMISSION_TEXT =
  'API Error: 403 {"type":"error","error":{"type":"permission_error",' +
  '"message":"not permitted","details":{"error_code":"workspace_access_denied"}},' +
  '"request_id":"req_fake0000000000000000"}';

function permissionMessages({ outputTokens = 0, text = PERMISSION_TEXT } = {}) {
  return [
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      api_error_status: 403,
      result: text,
      usage: { input_tokens: 0, output_tokens: outputTokens },
    },
  ];
}

test("api error facts: a 403's type, error_code and request_id from the CLI's own text", () => {
  assert.deepEqual(apiErrorFacts(permissionMessages()), {
    errorType: "permission_error",
    errorCode: "workspace_access_denied",
    requestId: "req_fake0000000000000000",
  });
  const none = { errorType: null, errorCode: null, requestId: null };
  assert.deepEqual(apiErrorFacts(permissionMessages({ outputTokens: 3 })), none);
  assert.deepEqual(
    apiErrorFacts(
      permissionMessages({
        text: 'API Error: 403 {"type":"error","error":{"type":"Permission Error::x","details":{"error_code":"a b"}},"request_id":"req_::x"}',
      }),
    ),
    none,
  );
});

test("api error facts: read from errors[] on the error_during_execution variant", () => {
  const body =
    'APIError: {"type":"error","error":{"type":"permission_error",' +
    '"message":"not permitted","details":{"error_code":"workspace_access_denied"}},' +
    '"request_id":"req_fake0000000000000000"}\n    at request (/x/y.js:1:1)';
  assert.deepEqual(apiErrorFacts(errorMessage([DIAGNOSTIC, body])), {
    errorType: "permission_error",
    errorCode: "workspace_access_denied",
    requestId: "req_fake0000000000000000",
  });
});

test("rate-limit windows: the max utilization per window, its newest status and reset", () => {
  assert.deepEqual(
    rateLimitWindows([
      windowEvent("allowed", "five_hour", 0.41),
      windowEvent("allowed_warning", "five_hour", 0.8237),
      windowEvent("allowed", "five_hour", 0.5, NEW_YEAR + 3600),
      windowEvent("allowed", "seven_day", undefined, NEW_YEAR + 86400),
      { type: "result", num_turns: 1 },
    ]),
    {
      five_hour: { utilization: 0.82, resetsAt: "2026-01-01T01:00:00Z", status: "allowed" },
      seven_day: { utilization: null, resetsAt: "2026-01-02T00:00:00Z", status: "allowed" },
    },
  );
});

test("rate-limit windows: only the documented windows, statuses and 0-1 fractions count", () => {
  assert.deepEqual(
    rateLimitWindows([
      windowEvent("allowed", "five hour\n", 0.9),
      windowEvent("allowed", "weekly", 0.9),
      windowEvent("allowed", undefined, 0.9),
      windowEvent("ok", "seven_day_opus", 0.9),
      windowEvent("allowed", "overage", 1.5),
      windowEvent("allowed", "overage", -0.1),
      windowEvent("allowed", "overage", "0.9"),
      windowEvent("rejected", "seven_day_sonnet", 1, "soon"),
    ]),
    {
      overage: { utilization: null, resetsAt: "2026-01-01T00:00:00Z", status: "allowed" },
      seven_day_sonnet: { utilization: 1, resetsAt: null, status: "rejected" },
    },
  );
  assert.deepEqual(rateLimitWindows([{ type: "result" }]), {});
});

const legLogFile = path.join(temporaryDirectory, "run-claude-cli-log.jsonl");
function legLog(...records) {
  fs.writeFileSync(legLogFile, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return readLegLog(legLogFile);
}

test("the leg log gives the leg's token usage and windows, from its last record", () => {
  assert.deepEqual(
    legLog(
      { usage: { input_tokens: 1 }, rate_limits: {} },
      {
        usage: {
          input_tokens: 12,
          output_tokens: 3400,
          cache_read_input_tokens: 2_345_678,
          cache_creation_input_tokens: 9100,
        },
        rate_limits: {
          five_hour: {
            utilization: 0.82,
            resets_at: "2026-01-01T00:00:00Z",
            status: "allowed_warning",
          },
          seven_day: { utilization: null, resets_at: null, status: "allowed" },
        },
      },
    ),
    {
      usage: { input: 12, output: 3400, cacheRead: 2_345_678, cacheCreation: 9100 },
      windows: {
        five_hour: {
          utilization: 0.82,
          resetsAt: "2026-01-01T00:00:00Z",
          status: "allowed_warning",
        },
        seven_day: { status: "allowed" },
      },
    },
  );
});

test("the leg log's values are re-checked: a forged value is dropped, the rest kept", () => {
  assert.deepEqual(
    legLog({
      usage: {
        input_tokens: -1,
        output_tokens: 1.5,
        cache_read_input_tokens: "12",
        cache_creation_input_tokens: 7,
      },
      rate_limits: {
        "evil\n::error::x": { utilization: 0.5, resets_at: null, status: "allowed" },
        five_hour: { utilization: 2, resets_at: "tomorrow", status: "allowed" },
        seven_day: { utilization: 0.3, resets_at: null, status: "ok" },
      },
    }),
    { usage: { cacheCreation: 7 }, windows: { five_hour: { status: "allowed" } } },
  );
  const none = { usage: null, windows: null };
  assert.deepEqual(legLog({ usage: {}, rate_limits: {} }), none);
  fs.writeFileSync(legLogFile, "not json\n");
  assert.deepEqual(readLegLog(legLogFile), none);
  assert.deepEqual(readLegLog(""), none);
  assert.deepEqual(readLegLog(path.join(temporaryDirectory, "never-written.jsonl")), none);
});

test("rate-limit windows read the snake_case form as well as the camelCase one", () => {
  assert.deepEqual(
    rateLimitWindows([
      snakeWindowEvent("allowed", "five_hour", 0.4),
      snakeWindowEvent("allowed_warning", "five_hour", 0.77, NEW_YEAR + 3600),
      windowEvent("allowed", "seven_day", 0.2, NEW_YEAR + 86400),
    ]),
    {
      five_hour: { utilization: 0.77, resetsAt: "2026-01-01T01:00:00Z", status: "allowed_warning" },
      seven_day: { utilization: 0.2, resetsAt: "2026-01-02T00:00:00Z", status: "allowed" },
    },
  );
});

test("resets and its window come from a rejected event in either field form", () => {
  const snakeStop = record([snakeWindowEvent("rejected", "seven_day")]);
  assert.equal(snakeStop.resetsAt, "2026-01-01T00:00:00Z");
  assert.equal(snakeStop.resetsWindow, "seven_day");
  const camelStop = record([rateLimitEvent("rejected", NEW_YEAR, "five_hour")]);
  assert.equal(camelStop.resetsAt, "2026-01-01T00:00:00Z");
  assert.equal(camelStop.resetsWindow, "five_hour");
});
