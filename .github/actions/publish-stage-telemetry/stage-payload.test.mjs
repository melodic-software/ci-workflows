import assert from "node:assert/strict";
import { test } from "node:test";

import { buildTelemetryPayload } from "./stage-payload.mjs";

test("buildTelemetryPayload builds agent-leg telemetry payload cleanly", () => {
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "code-review",
    STAGE: "agent-leg",
    LANE: "code-review",
    TASK_RESULT: "success",
    FAILURE_CLASS: "",
    PARENT_TRACEPARENT: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    RUN_ID: "1234",
    RUN_ATTEMPT: "2",
    JOB_ID: "run-agent-leg",
    CREDENTIAL: "OPENAI_API_KEY",
    MODELS: "gpt-5.3-codex, gpt-5-mini",
    TURNS: "4",
    MAX_TURNS: "25",
    EFFORT: " high ",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });

  assert.equal(payload.pipelineName, "agent-leg");
  assert.equal(payload.taskName, "code-review");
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

test("buildTelemetryPayload builds pr-pipeline telemetry payload with verifyHold KPI event and rollup", () => {
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "factory-pr-pipeline",
    TASK_NAME: "publish-pipeline-verdict",
    STAGE: "pr-pipeline",
    LANE: "pr-pipeline",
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
  assert.deepEqual(payload.kpiEvents, [
    { kind: "pr-ci-hold", holdCount: 1, recheckCount: 0 },
  ]);
  assert.equal(payload.rollupOutputFile, "/tmp/telemetry/rollup.jsonl");

  const emptyHoldPayload = buildTelemetryPayload({
    PIPELINE_NAME: "factory-pr-pipeline",
    TASK_NAME: "publish-pipeline-verdict",
    STAGE: "pr-pipeline",
    LANE: "pr-pipeline",
    TASK_RESULT: "success",
    ENTITY_KIND: "pr",
    ENTITY_ID: "43",
    VERIFY_HOLD: "",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.deepEqual(emptyHoldPayload.kpiEvents, [
    { kind: "pr-ci-hold", holdCount: 0, recheckCount: 0 },
  ]);
});

test("buildTelemetryPayload parses real token, cost, and duration metrics and ignores invalid values", () => {
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "dossier-explore",
    STAGE: "agent-leg",
    LANE: "dossier-explore",
    TASK_RESULT: "success",
    DURATION_MS: "18420",
    INPUT_TOKENS: "4500",
    OUTPUT_TOKENS: "920",
    CACHE_READ_TOKENS: "31000",
    COST_USD: "0.0425",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });

  assert.equal(payload.durationMs, 18420);
  assert.equal(payload.inputTokens, 4500);
  assert.equal(payload.outputTokens, 920);
  assert.equal(payload.cacheReadTokens, 31000);
  assert.equal(payload.costUsd, 0.0425);

  const zeroPayload = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "dossier-explore",
    STAGE: "agent-leg",
    LANE: "dossier-explore",
    TASK_RESULT: "success",
    DURATION_MS: "0",
    INPUT_TOKENS: "0",
    OUTPUT_TOKENS: "0",
    CACHE_READ_TOKENS: "0",
    COST_USD: "0",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.equal(zeroPayload.durationMs, 0);
  assert.equal(zeroPayload.inputTokens, 0);
  assert.equal(zeroPayload.outputTokens, 0);
  assert.equal(zeroPayload.cacheReadTokens, 0);
  assert.equal(zeroPayload.costUsd, 0);

  const invalidPayload = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "dossier-explore",
    STAGE: "agent-leg",
    LANE: "dossier-explore",
    TASK_RESULT: "success",
    DURATION_MS: "-5",
    INPUT_TOKENS: "12.5",
    OUTPUT_TOKENS: "10abc",
    CACHE_READ_TOKENS: "NaN",
    COST_USD: "-0.1",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.equal(invalidPayload.durationMs, undefined);
  assert.equal(invalidPayload.inputTokens, undefined);
  assert.equal(invalidPayload.outputTokens, undefined);
  assert.equal(invalidPayload.cacheReadTokens, undefined);
  assert.equal(invalidPayload.costUsd, undefined);
});

test("buildTelemetryPayload parses explicit handoff boolean and handoffReason", () => {
  const handoffTrue = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "code-review",
    STAGE: "agent-leg",
    LANE: "code-review",
    TASK_RESULT: "failure",
    FAILURE_CLASS: "rate-limit",
    HANDOFF: "true",
    HANDOFF_REASON: "limit-stop",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.equal(handoffTrue.handoff, true);
  assert.equal(handoffTrue.handoffReason, "limit-stop");

  const handoffFalse = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "code-review",
    STAGE: "agent-leg",
    LANE: "code-review",
    TASK_RESULT: "failure",
    FAILURE_CLASS: "max-turns",
    HANDOFF: "false",
    HANDOFF_REASON: "",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.equal(handoffFalse.handoff, false);
  assert.equal(handoffFalse.handoffReason, undefined);
});

test("buildTelemetryPayload parses cacheCreationTokens, stopReason, and fallbackReason", () => {
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "work-resolve",
    STAGE: "agent-leg",
    LANE: "work-resolve",
    TASK_RESULT: "success",
    CACHE_CREATION_TOKENS: "1250",
    STOP_REASON: "end_turn",
    FALLBACK_REASON: "credit-stop",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.equal(payload.cacheCreationTokens, 1250);
  assert.equal(payload.stopReason, "end_turn");
  assert.equal(payload.fallbackReason, "credit-stop");

  const zeroPayload = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "work-resolve",
    STAGE: "agent-leg",
    LANE: "work-resolve",
    TASK_RESULT: "success",
    CACHE_CREATION_TOKENS: "0",
    STOP_REASON: "  ",
    FALLBACK_REASON: "",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.equal(zeroPayload.cacheCreationTokens, 0);
  assert.equal(zeroPayload.stopReason, undefined);
  assert.equal(zeroPayload.fallbackReason, undefined);

  const invalidPayload = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "work-resolve",
    STAGE: "agent-leg",
    LANE: "work-resolve",
    TASK_RESULT: "success",
    CACHE_CREATION_TOKENS: "-42",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.equal(invalidPayload.cacheCreationTokens, undefined);
});
