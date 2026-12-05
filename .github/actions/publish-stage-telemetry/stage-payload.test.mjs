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
