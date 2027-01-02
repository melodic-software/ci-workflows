"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { schema, schemaErrors } = require("./record-schema.cjs");
const {
  MARKER,
  limitEvent,
  readRecord,
  runOutcome,
  successResult,
  writeExecutionFile,
} = require("./outcome-step-fixtures.cjs");

const temporaryDirectory = makeTemporaryDirectory("outcome-");

test("with log-file the record carries the leg's token usage and windows from that log alone", async () => {
  const executionFile = writeExecutionFile([
    limitEvent({
      status: "allowed",
      rateLimitType: "seven_day",
      utilization: 0.1,
      resetsAt: 1767225600,
    }),
    successResult({ num_turns: 4, usage: { input_tokens: 999 } }),
  ]);
  const logFile = path.join(temporaryDirectory, "lane-runner-log.jsonl");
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
    five_hour: { utilization: 0.75, resetsAt: "2026-01-01T05:00:00Z", status: "allowed_warning" },
  });
  assert.deepEqual(schemaErrors(schema, record), []);
  const without = readRecord((await runOutcome(inputs)).notices[0]);
  assert.equal("usage" in without || "windows" in without, false);
});

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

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
  fs.writeFileSync(path.join(budgetDir, "lanes-app"), "201 5000 4999 1 1792645200 core\n");
  const executionFile = writeExecutionFile([successResult({ num_turns: 4, duration_ms: 61234 })]);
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
  const executionFile = writeExecutionFile([successResult({ num_turns: 4 })]);
  const base = {
    outcome: "success",
    executionFile,
    laneId: "pr-review",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
  };
  const fields = ["durationMs", "runId", "runAttempt", "traceId", "spanId", "githubCalls"];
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
    (await runOutcome({ ...base, runId: "42; rm", runAttempt: "1", jobId: "review" })).notices[0],
  );
  assert.equal("runId" in forged || "traceId" in forged || "spanId" in forged, false);
});

test("parent-traceparent preserves root traceId and sets parentSpanId on lane-outcome record", async () => {
  const file = writeExecutionFile([successResult({ num_turns: 4 })]);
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
