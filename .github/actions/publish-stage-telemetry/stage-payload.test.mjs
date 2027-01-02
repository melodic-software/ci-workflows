import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { compileSchemaFromFile } from "#automation-core/runtime";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { executeCommandAsync } from "../run-automation-core/cli.ts";
import { buildTelemetryPayload, laneRecordLine } from "./stage-payload.mjs";

const LIFECYCLE_SCHEMA = path.resolve("schemas/v1/lifecycle-event.schema.json");

const readJsonLines = (file) =>
  fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

const agentStagePayload = (env) =>
  buildTelemetryPayload({
    PIPELINE_NAME: "run-agent-stage",
    STAGE: "run-agent-stage",
    TASK_RESULT: "success",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
    ...env,
  });

test("buildTelemetryPayload builds run-agent-stage telemetry payload cleanly", () => {
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "code-review",
    STAGE: "run-agent-stage",
    CAPABILITY: "code-review",
    TASK_RESULT: "success",
    FAILURE_CLASS: "",
    PARENT_TRACEPARENT: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    RUN_ID: "1234",
    RUN_ATTEMPT: "2",
    JOB_ID: "run-agent",
    CREDENTIAL: "OPENAI_API_KEY",
    MODELS: "gpt-5.3-codex, gpt-5-mini",
    TURNS: "4",
    MAX_TURNS: "25",
    EFFORT: " high ",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });

  assert.equal(payload.pipelineName, "run-agent-stage");
  assert.equal(payload.taskName, "code-review");
  assert.equal(payload.capability, "code-review");
  assert.equal(payload.taskResult, "success");
  assert.equal(payload.failureClass, null);
  assert.equal(payload.credentialSecretName, "OPENAI_API_KEY");
  assert.deepEqual(payload.models, ["gpt-5.3-codex", "gpt-5-mini"]);
  assert.equal(payload.turns, 4);
  assert.equal(payload.maxTurns, 25);
  assert.equal(payload.effort, "high");
  assert.equal(payload.otelOutputFile, "/tmp/telemetry/otel.jsonl");
  assert.equal(payload.kpiEvents, undefined);
});

test("buildTelemetryPayload builds review-pull-request telemetry payload with verifyHold KPI event and rollup", () => {
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "review-pull-request",
    TASK_NAME: "publish-pipeline-verdict",
    STAGE: "pull-request-review",
    CAPABILITY: "pull-request-review",
    TASK_RESULT: "hold",
    ENTITY_KIND: "pr",
    ENTITY_ID: "42",
    VERIFY_HOLD: "true",
    RUN_ID: "5678",
    RUN_ATTEMPT: "1",
    JOB_ID: "publish-pipeline-verdict",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
    ROLLUP_FILE: "/tmp/telemetry/rollup.jsonl",
  });

  assert.equal(payload.taskResult, "failure");
  assert.equal(payload.entityKind, "pr");
  assert.equal(payload.entityId, "42");
  assert.deepEqual(payload.kpiEvents, [{ kind: "pr-ci-hold", holdCount: 1, recheckCount: 0 }]);
  assert.equal(payload.rollupOutputFile, "/tmp/telemetry/rollup.jsonl");

  const emptyHoldPayload = buildTelemetryPayload({
    PIPELINE_NAME: "review-pull-request",
    TASK_NAME: "publish-pipeline-verdict",
    STAGE: "pull-request-review",
    CAPABILITY: "pull-request-review",
    TASK_RESULT: "success",
    ENTITY_KIND: "pr",
    ENTITY_ID: "43",
    VERIFY_HOLD: "",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.deepEqual(emptyHoldPayload.kpiEvents, [
    { kind: "pr-ci-hold", holdCount: 0, recheckCount: 0 },
  ]);
  assert.equal(emptyHoldPayload.baseRef, undefined);
});

test("buildTelemetryPayload records the base branch the review checked", () => {
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "review-pull-request",
    TASK_RESULT: "success",
    ENTITY_KIND: "pr",
    ENTITY_ID: "42",
    TELEMETRY_BASE_REF: " feat/parent ",
  });
  assert.equal(payload.baseRef, "feat/parent");
  assert.equal(buildTelemetryPayload({ TELEMETRY_BASE_REF: " " }).baseRef, undefined);
});

test("review telemetry counts every review hold once", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const load = createRequire(import.meta.url);
  const { evaluate } = load(path.join(root, ".github/scripts/actions-expression.cjs"));
  const { parseWorkflow } = load(path.join(root, ".github/scripts/workflow-yaml.cjs"));
  const { runs } = parseWorkflow(
    fs.readFileSync(path.join(root, ".github/actions/publish-pr-verdict/action.yml"), "utf8"),
  );
  const { with: inputs } = runs.steps.find((step) => step.id === "emit-telemetry");
  const holdCount = (outputs) =>
    buildTelemetryPayload({
      OPTIONS_JSON: String(
        evaluate(inputs["options-json"], {
          inputs: { "pr-number": "42", traceparent: "" },
          github: { run_id: "1", run_attempt: "1" },
          steps: { publish: { outputs } },
        }),
      ),
    }).kpiEvents[0].holdCount;
  for (const [verifyHold, outcome, expected] of [
    ["false", "hold", 1],
    ["true", "hold", 1],
    ["true", "fail", 1],
    ["false", "fail", 0],
    ["false", "pass", 0],
    [undefined, undefined, 0],
  ]) {
    assert.equal(
      holdCount({ "verify-hold": verifyHold, "pipeline-outcome": outcome }),
      expected,
      `${verifyHold} ${outcome}`,
    );
  }
});

test("buildTelemetryPayload parses real token, cost, and duration metrics and ignores invalid values", () => {
  const payload = agentStagePayload({
    DURATION_MS: "18420",
    INPUT_TOKENS: "4500",
    OUTPUT_TOKENS: "920",
    CACHE_READ_TOKENS: "31000",
    COST_USD: "0.0425",
  });

  assert.equal(payload.durationMs, 18420);
  assert.equal(payload.inputTokens, 4500);
  assert.equal(payload.outputTokens, 920);
  assert.equal(payload.cacheReadTokens, 31000);
  assert.equal(payload.costUsd, 0.0425);

  const zeroPayload = agentStagePayload({
    DURATION_MS: "0",
    INPUT_TOKENS: "0",
    OUTPUT_TOKENS: "0",
    CACHE_READ_TOKENS: "0",
    COST_USD: "0",
  });
  assert.equal(zeroPayload.durationMs, 0);
  assert.equal(zeroPayload.inputTokens, 0);
  assert.equal(zeroPayload.outputTokens, 0);
  assert.equal(zeroPayload.cacheReadTokens, 0);
  assert.equal(zeroPayload.costUsd, 0);

  const invalidPayload = agentStagePayload({
    DURATION_MS: "-5",
    INPUT_TOKENS: "12.5",
    OUTPUT_TOKENS: "10abc",
    CACHE_READ_TOKENS: "NaN",
    COST_USD: "-0.1",
  });
  assert.equal(invalidPayload.durationMs, undefined);
  assert.equal(invalidPayload.inputTokens, undefined);
  assert.equal(invalidPayload.outputTokens, undefined);
  assert.equal(invalidPayload.cacheReadTokens, undefined);
  assert.equal(invalidPayload.costUsd, undefined);
});

test("buildTelemetryPayload parses explicit handoff boolean and handoffReason", () => {
  const handoffTrue = agentStagePayload({
    TASK_RESULT: "failure",
    FAILURE_CLASS: "rate-limit",
    HANDOFF: "true",
    HANDOFF_REASON: "limit-stop",
  });
  assert.equal(handoffTrue.handoff, true);
  assert.equal(handoffTrue.handoffReason, "limit-stop");

  const handoffFalse = agentStagePayload({
    TASK_RESULT: "failure",
    FAILURE_CLASS: "max-turns",
    HANDOFF: "false",
    HANDOFF_REASON: "",
  });
  assert.equal(handoffFalse.handoff, false);
  assert.equal(handoffFalse.handoffReason, undefined);
});

test("buildTelemetryPayload parses cacheCreationTokens, stopReason, and fallbackReason", () => {
  const payload = agentStagePayload({
    CACHE_CREATION_TOKENS: "1250",
    STOP_REASON: "end_turn",
    FALLBACK_REASON: "credit-stop",
  });
  assert.equal(payload.cacheCreationTokens, 1250);
  assert.equal(payload.stopReason, "end_turn");
  assert.equal(payload.fallbackReason, "credit-stop");

  const zeroPayload = agentStagePayload({
    CACHE_CREATION_TOKENS: "0",
    STOP_REASON: "  ",
    FALLBACK_REASON: "",
  });
  assert.equal(zeroPayload.cacheCreationTokens, 0);
  assert.equal(zeroPayload.stopReason, undefined);
  assert.equal(zeroPayload.fallbackReason, undefined);

  const invalidPayload = agentStagePayload({ CACHE_CREATION_TOKENS: "-42" });
  assert.equal(invalidPayload.cacheCreationTokens, undefined);
});

test("buildTelemetryPayload derives URLs and forwards provider, harness, and workType for automation core", async () => {
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "code-review",
    STAGE: "code-review",
    CAPABILITY: "pull-request-review",
    TASK_RESULT: "success",
    ENTITY_KIND: "pr",
    ENTITY_ID: "42",
    GITHUB_REPOSITORY: "melodic-software/ci-workflows",
    GITHUB_SERVER_URL: "https://github.com",
    RUN_ID: "99",
    RUNNER_OS: "Linux",
    PROVIDER: "openai",
    HARNESS: "codex-cli",
    WORK_TYPE: "review",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
    LIFECYCLE_FILE: "/tmp/telemetry/lifecycle-event.v1.jsonl",
  });
  assert.equal(payload.runUrl, "https://github.com/melodic-software/ci-workflows/actions/runs/99");
  assert.equal(payload.entityUrl, "https://github.com/melodic-software/ci-workflows/pull/42");
  const startedAt = Date.now() - 2500;
  const derivedDuration = buildTelemetryPayload({
    STAGE: "checks",
    TASK_RESULT: "success",
    OPTIONS_JSON: JSON.stringify({ "start-time-ms": String(startedAt) }),
  });
  assert.equal(derivedDuration.startTimeMs, startedAt);
  assert.equal(typeof derivedDuration.durationMs, "number");
  assert.ok(derivedDuration.durationMs >= 2000);
  assert.equal(payload.runner, "Linux");
  assert.equal(payload.provider, "openai");
  assert.equal(payload.harness, "codex-cli");
  assert.equal(payload.workType, "review");

  const tmpDir = makeTemporaryDirectory("stage-telemetry-e2e-");
  const otelFile = path.join(tmpDir, "otel.jsonl");
  const lifecycleFile = path.join(tmpDir, "lifecycle-event.v1.jsonl");
  const e2ePayload = buildTelemetryPayload({
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "code-review",
    STAGE: "code-review",
    CAPABILITY: "pull-request-review",
    TASK_RESULT: "success",
    ENTITY_KIND: "pr",
    ENTITY_ID: "42",
    GITHUB_REPOSITORY: "melodic-software/ci-workflows",
    GITHUB_SERVER_URL: "https://github.com",
    RUN_ID: "99",
    RUNNER_OS: "Linux",
    MODELS: "gpt-5.4",
    OTEL_FILE: otelFile,
    LIFECYCLE_FILE: lifecycleFile,
  });
  await executeCommandAsync({
    command: "emit-telemetry",
    workspaceDir: process.cwd(),
    stage: "code-review",
    payload: e2ePayload,
  });
  const validate = compileSchemaFromFile(LIFECYCLE_SCHEMA);
  const events = readJsonLines(lifecycleFile);
  assert.equal(events.length, 1);
  assert.equal(validate(events[0]), true, JSON.stringify(validate.errors));
  assert.equal(events[0].workItemRef, undefined);
  assert.equal(events[0].dispatchMetadata.entityKind, "pr");
  assert.equal(events[0].dispatchMetadata.entityId, "42");
  assert.equal(
    events[0].deepLinks[0].url,
    "https://github.com/melodic-software/ci-workflows/pull/42",
  );
  assert.equal(
    events[0].runRef.url,
    "https://github.com/melodic-software/ci-workflows/actions/runs/99",
  );
});

test("publish-stage-telemetry lifecycle contract pins required fields for downstream PR verdict and issue consumers", async () => {
  const schema = JSON.parse(fs.readFileSync(LIFECYCLE_SCHEMA, "utf8"));
  assert.deepEqual(
    schema.required,
    [
      "schemaVersion",
      "eventId",
      "eventType",
      "timestamp",
      "traceparent",
      "repository",
      "stage",
      "status",
      "runRef",
      "deepLinks",
      "dispatchMetadata",
    ],
    "lifecycle-event.schema.json required top-level fields are a cross-repo consumer contract; changing them requires coordinated consumer migration",
  );
  assert.equal(
    schema.required.includes("workItemRef"),
    false,
    "workItemRef is optional (present for issue entities, omitted for PR/run-only entities)",
  );

  const validate = compileSchemaFromFile(LIFECYCLE_SCHEMA);
  const tmpDir = makeTemporaryDirectory("stage-telemetry-contract-");
  const prOtelFile = path.join(tmpDir, "pr-telemetry.jsonl");
  const prLifecycleFile = path.join(tmpDir, "pr-lifecycle.v1.jsonl");
  const prPayload = buildTelemetryPayload({
    PIPELINE_NAME: "review-pull-request",
    TASK_NAME: "publish-pipeline-verdict",
    STAGE: "review",
    CAPABILITY: "pull-request-review",
    TASK_RESULT: "success",
    ENTITY_KIND: "pr",
    ENTITY_ID: "22706",
    TELEMETRY_BASE_REF: "main",
    GITHUB_REPOSITORY: "melodic-software/example",
    GITHUB_SERVER_URL: "https://github.com",
    RUN_ID: "50678727037",
    RUN_ATTEMPT: "1",
    RUNNER_OS: "Linux",
    OTEL_FILE: prOtelFile,
    LIFECYCLE_FILE: prLifecycleFile,
  });
  await executeCommandAsync({
    command: "emit-telemetry",
    workspaceDir: process.cwd(),
    stage: "review",
    payload: prPayload,
  });

  const prLifecycleEvents = readJsonLines(prLifecycleFile);
  assert.equal(prLifecycleEvents.length, 1);
  const prEvent = prLifecycleEvents[0];
  assert.equal(validate(prEvent), true, JSON.stringify(validate.errors));
  assert.equal(prEvent.schemaVersion, 1);
  assert.equal(prEvent.eventType, "stage.completed");
  assert.equal(prEvent.stage, "review");
  assert.equal(prEvent.status, "completed");
  assert.equal(prEvent.repository, "melodic-software/example");
  assert.equal("workItemRef" in prEvent, false);
  assert.equal(prEvent.runRef.id, "50678727037");
  assert.equal(prEvent.runRef.attempt, 1);
  assert.equal(prEvent.dispatchMetadata.capability, "pull-request-review");
  assert.equal(prEvent.dispatchMetadata.outcome, "success");
  assert.equal(prEvent.dispatchMetadata.entityKind, "pr");
  assert.equal(prEvent.dispatchMetadata.entityId, "22706");
  assert.equal(prEvent.dispatchMetadata.baseRef, "main");
  assert.equal(prEvent.dispatchMetadata.runId, "50678727037");
  assert.equal(prEvent.dispatchMetadata.runAttempt, 1);
  assert.deepEqual(prEvent.deepLinks, [
    { label: "PR #22706", url: "https://github.com/melodic-software/example/pull/22706" },
  ]);

  const embeddedLifecycle = readJsonLines(prOtelFile).find((record) => record.schemaVersion === 1);
  assert.deepEqual(
    embeddedLifecycle,
    prEvent,
    "telemetry.jsonl must carry the exact same schema-validated lifecycle event as lifecycle-event.v1.jsonl",
  );

  const issueOtelFile = path.join(tmpDir, "issue-telemetry.jsonl");
  const issueLifecycleFile = path.join(tmpDir, "issue-lifecycle.v1.jsonl");
  const issuePayload = buildTelemetryPayload({
    PIPELINE_NAME: "triage-work-item",
    TASK_NAME: "triage",
    STAGE: "triage",
    CAPABILITY: "work-triage",
    TASK_RESULT: "success",
    ENTITY_KIND: "issue",
    ENTITY_ID: "22648",
    GITHUB_REPOSITORY: "melodic-software/example",
    GITHUB_SERVER_URL: "https://github.com",
    RUN_ID: "50678727038",
    RUN_ATTEMPT: "2",
    RUNNER_OS: "Linux",
    OTEL_FILE: issueOtelFile,
    LIFECYCLE_FILE: issueLifecycleFile,
  });
  await executeCommandAsync({
    command: "emit-telemetry",
    workspaceDir: process.cwd(),
    stage: "triage",
    payload: issuePayload,
  });
  const [issueEvent, ...otherEvents] = readJsonLines(issueLifecycleFile);
  assert.deepEqual(otherEvents, []);
  assert.equal(validate(issueEvent), true, JSON.stringify(validate.errors));
  assert.deepEqual(issueEvent.workItemRef, {
    provider: "github",
    id: "22648",
    url: "https://github.com/melodic-software/example/issues/22648",
  });
  assert.equal(issueEvent.dispatchMetadata.entityKind, "issue");
  assert.equal(issueEvent.dispatchMetadata.entityId, "22648");
});

const RECORD_MARKER = "lane-outcome ";
const recordOf = (line) =>
  JSON.parse(line.slice(line.indexOf(RECORD_MARKER) + RECORD_MARKER.length));

const SKIPPED_KEY_LEG = Object.freeze({
  PIPELINE_NAME: "custom-maintenance",
  TASK_NAME: "custom-maintenance",
  STAGE: "custom-maintenance",
  LANE: "custom-maintenance",
  CAPABILITY: "custom-maintenance",
  LEG_ID: "key",
  TASK_RESULT: "skipped",
  FAILURE_CLASS: "credit-stop",
  HANDOFF: "true",
  CREDENTIAL: "ISSUE_LANE_CLAUDE_API_KEY",
  RUN_ID: "1234",
  RUN_ATTEMPT: "2",
  JOB_ID: "apply",
});

test("laneRecordLine writes a skipped key leg's lane-outcome record as a notice, as report-lane-outcome did for it", () => {
  const line = laneRecordLine(SKIPPED_KEY_LEG);
  assert.match(line, /^::notice::custom-maintenance leg recorded\. lane-outcome \{/u);
  assert.deepEqual(recordOf(line), {
    v: 1,
    lane: "custom-maintenance",
    outcome: "skip",
    class: "credit-stop",
    credential: { secret: "ISSUE_LANE_CLAUDE_API_KEY", kind: "api-key", role: "ISSUE_LANE" },
    handoff: true,
    runId: 1234,
    runAttempt: 2,
    traceId: "53cffdbf9f7aa9e7814e89d72690c3e5",
    spanId: "67236d9dcb11ff76",
  });
});

test("laneRecordLine records a model leg's turns, cost and tokens, and continues a parent trace with its parent span", () => {
  const record = recordOf(
    laneRecordLine({
      ...SKIPPED_KEY_LEG,
      TASK_RESULT: "success",
      FAILURE_CLASS: "",
      HANDOFF: "false",
      CREDENTIAL: "EVALS_CLAUDE_CODE_OAUTH_TOKEN",
      FALLBACK_REASON: "credit-stop",
      TURNS: "7",
      MAX_TURNS: "30",
      DURATION_MS: "61000",
      COST_USD: "0.25",
      INPUT_TOKENS: "120",
      OUTPUT_TOKENS: "45",
      MODELS: "claude-opus-5-5, not a model",
      PARENT_TRACEPARENT: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    }),
  );
  assert.equal(record.outcome, "success");
  assert.equal(record.class, undefined);
  assert.deepEqual(record.credential, {
    secret: "EVALS_CLAUDE_CODE_OAUTH_TOKEN",
    kind: "oauth-token",
    role: "EVALS",
  });
  assert.deepEqual(record.fallback, { reason: "credit-stop" });
  assert.equal(record.handoff, undefined);
  assert.deepEqual(
    {
      turns: record.turns,
      maxTurns: record.maxTurns,
      durationMs: record.durationMs,
      costUsd: record.costUsd,
    },
    { turns: 7, maxTurns: 30, durationMs: 61000, costUsd: 0.25 },
  );
  assert.deepEqual(record.usage, { input: 120, output: 45 });
  assert.deepEqual(record.models, ["claude-opus-5-5"]);
  assert.equal(record.traceId, "a".repeat(32));
  assert.equal(record.parentSpanId, "b".repeat(16));
});

test("laneRecordLine gives a failed leg with no class the class other, since a reader drops a failure without one", () => {
  const line = laneRecordLine({
    ...SKIPPED_KEY_LEG,
    TASK_RESULT: "failure",
    FAILURE_CLASS: "",
    HANDOFF: "false",
  });
  assert.match(line, /^::warning::/u);
  assert.deepEqual(
    { outcome: recordOf(line).outcome, class: recordOf(line).class },
    { outcome: "failure", class: "other" },
  );
  assert.equal(
    recordOf(laneRecordLine({ ...SKIPPED_KEY_LEG, FAILURE_CLASS: "no-such-class" })).class,
    "other",
  );
});

test("laneRecordLine writes nothing when the caller opts out or the leg names no Claude credential", () => {
  assert.notEqual(laneRecordLine(SKIPPED_KEY_LEG), "");
  assert.equal(laneRecordLine({ ...SKIPPED_KEY_LEG, LANE_RECORD: "false" }), "");
  assert.equal(laneRecordLine({ ...SKIPPED_KEY_LEG, CREDENTIAL: "" }), "");
  assert.equal(laneRecordLine({ ...SKIPPED_KEY_LEG, CREDENTIAL: "OPENAI_API_KEY" }), "");
});

test("stage-payload.mjs prints the lane-outcome annotation after staging the payload", () => {
  const dir = makeTemporaryDirectory("stage-payload-record-");
  const payloadFile = path.join(dir, "payload.json");
  const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "stage-payload.mjs")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...SKIPPED_KEY_LEG, PAYLOAD_FILE: payloadFile },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(fs.readFileSync(payloadFile, "utf8")).taskResult, "skipped");
  const lines = run.stdout.split("\n").filter((l) => l.startsWith("::"));
  assert.equal(lines.length, 1, run.stdout);
  assert.equal(recordOf(lines[0]).class, "credit-stop");
});

test("buildTelemetryPayload forwards sanitized judgeProvenance from AUTOMATION_RUN_RESULT_FILE into emit-telemetry", async () => {
  const dir = makeTemporaryDirectory("stage-payload-jp-");
  const taintedSecret = ["ghp", "abcdefghijklmnopqrstuvwxyz0123"].join("_");
  const runResultFile = path.join(dir, "run-result.v1.json");
  const lifecycleFile = path.join(dir, "lifecycle-event.v1.jsonl");
  const payloadFile = path.join(dir, "telemetry-payload.json");
  fs.writeFileSync(
    runResultFile,
    JSON.stringify({
      judgeProvenance: {
        catalogSha: "A".repeat(40),
        resolvedModelId: `claude-sonnet-5-5 ${taintedSecret}`,
        rubricHash: "B".repeat(64),
      },
    }),
  );

  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "code-review",
    STAGE: "code-review",
    CAPABILITY: "code-review",
    LEG_ID: "p01-primary",
    PARTITION_ID: "partition-01",
    TASK_RESULT: "success",
    PARENT_TRACEPARENT: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    RUN_ID: "99",
    RUN_ATTEMPT: "1",
    JOB_ID: "run-agent",
    OTEL_FILE: path.join(dir, "telemetry.jsonl"),
    LIFECYCLE_FILE: lifecycleFile,
    AUTOMATION_RUN_RESULT_FILE: runResultFile,
  });
  assert.deepEqual(payload.judgeProvenance, {
    catalogSha: "a".repeat(40),
    resolvedModelId: "claude-sonnet-5-5 [REDACTED]",
    rubricHash: "b".repeat(64),
  });
  fs.writeFileSync(payloadFile, JSON.stringify(payload));
  const res = await executeCommandAsync({
    command: "emit-telemetry",
    workspaceDir: dir,
    payloadFile,
  });
  const event = readJsonLines(lifecycleFile).at(-1);
  assert.deepEqual(event.dispatchMetadata.judgeProvenance, {
    catalogSha: "a".repeat(40),
    resolvedModelId: "claude-sonnet-5-5 [REDACTED]",
    rubricHash: "b".repeat(64),
  });
  assert.doesNotMatch(JSON.stringify(res), new RegExp(taintedSecret));

  const fallbackPayload = buildTelemetryPayload({
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "code-review",
    STAGE: "code-review",
    TASK_RESULT: "success",
    RUN_ID: "100",
    RUN_ATTEMPT: "1",
    AUTOMATION_RUN_RESULT_FILE: path.join(dir, "missing.json"),
  });
  assert.equal(Object.hasOwn(fallbackPayload, "judgeProvenance"), false);
});

test("buildTelemetryPayload gives no counts without messages of Claude Code", () => {
  const dir = makeTemporaryDirectory("stage-payload-starts-");
  const messagesFile = path.join(dir, "transcript.jsonl");
  const countsIn = (file) => {
    const payload = buildTelemetryPayload({ STAGE: "code-review", LANE_MESSAGES_FILE: file });
    return [payload.subagents, payload.workflows];
  };
  const none = { started: 0, completed: 0, failed: 0, stopped: 0 };
  fs.writeFileSync(messagesFile, '{"type":"system","subtype":"init"}\nnot json\n');
  assert.deepEqual(countsIn(messagesFile), [none, none]);
  fs.writeFileSync(messagesFile, '{"type":"thread.started"}\n');
  for (const file of [messagesFile, path.join(dir, "missing.jsonl"), "", undefined]) {
    assert.deepEqual(countsIn(file), [undefined, undefined], String(file));
  }
});

test("buildTelemetryPayload applies the shared token rules to the resolved model id", () => {
  const dir = makeTemporaryDirectory("stage-payload-model-");
  const runResultFile = path.join(dir, "run-result.v1.json");
  const value = "Ab1".repeat(12);
  const jwt = [`eyJ${value}`, value, value].join(".");
  for (const [text, expected] of [
    [`ghs_1234567_${jwt}`, "[REDACTED]"],
    [jwt, "[REDACTED]"],
    [["xoxb", value].join("-"), "[REDACTED]"],
    [["sk", value.slice(0, 8)].join("-"), "[REDACTED]"],
    [`AIza${value.slice(0, 20)}`, "[REDACTED]"],
    ...["\n", "\t", "\f", "\v", "\u0085"].map((gap) => [
      `Bearer${gap}Ab1Ab1Ab`,
      "Bearer [REDACTED]",
    ]),
    ["claude-opus-5-5[1m]", "claude-opus-5-5[1m]"],
  ]) {
    fs.writeFileSync(
      runResultFile,
      JSON.stringify({
        judgeProvenance: {
          catalogSha: "a".repeat(40),
          resolvedModelId: `model ${text}`,
          rubricHash: "b".repeat(64),
        },
      }),
    );
    const { judgeProvenance } = buildTelemetryPayload({
      AUTOMATION_RUN_RESULT_FILE: runResultFile,
    });
    assert.equal(judgeProvenance.resolvedModelId, `model ${expected}`);
  }
});

test("stage telemetry distinguishes an absent harness count from zero", () => {
  const payload = (count) =>
    buildTelemetryPayload({
      OPTIONS_JSON: JSON.stringify({ "harness-problems": count, "harness-problems-json": "[]" }),
    });
  assert.equal(Object.hasOwn(payload(""), "harnessProblemsCount"), false);
  assert.equal(payload("0").harnessProblemsCount, 0);
});

test("buildTelemetryPayload propagates bounded, sanitized harnessProblems alongside harnessProblemsCount", () => {
  const dir = makeTemporaryDirectory("stage-payload-hp-");
  const runResultFile = path.join(dir, "run-result.v1.json");
  const leakedToken = ["ghp", "1234567890abcdefghijklmn"].join("_");
  fs.writeFileSync(
    runResultFile,
    JSON.stringify({ harnessProblems: ["stderr from /opt/actions-runner"] }),
  );
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "run-agent-stage",
    STAGE: "code-review",
    TASK_RESULT: "failure",
    HARNESS_PROBLEMS: "2",
    HARNESS_PROBLEMS_JSON: JSON.stringify([
      `broken tool at /opt/actions-runner/_work with ${leakedToken}`,
      "missing ripgrep",
    ]),
    AUTOMATION_RUN_RESULT_FILE: runResultFile,
  });
  assert.equal(payload.harnessProblemsCount, 2);
  assert.equal(Array.isArray(payload.harnessProblems), true);
  assert.equal(payload.harnessProblems.length, 2);
  assert.equal(payload.harnessProblems[1], "missing ripgrep");
  assert.equal(JSON.stringify(payload).includes(leakedToken), false);
  assert.equal(JSON.stringify(payload).includes("/opt/actions-runner"), false);
  assert.doesNotMatch(JSON.stringify(payload), /stderr from/u);
});
