import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommandAsync } from "../run-automation-core/cli.ts";
import { buildTelemetryPayload } from "./stage-payload.mjs";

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
  assert.deepEqual(payload.kpiEvents, [
    { kind: "pr-ci-hold", holdCount: 1, recheckCount: 0 },
  ]);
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
});

test("review telemetry counts every review hold once", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const load = createRequire(import.meta.url);
  const { evaluate } = load(
    path.join(root, ".github/scripts/actions-expression.cjs"),
  );
  const { parseWorkflow } = load(
    path.join(root, ".github/scripts/workflow-yaml.cjs"),
  );
  const { jobs } = parseWorkflow(
    fs.readFileSync(
      path.join(root, ".github/workflows/review-pull-request.yml"),
      "utf8",
    ),
  );
  const { with: inputs } = jobs["publish-pipeline-verdict"].steps.find(
    (step) => step.id === "emit-telemetry",
  );
  const holdCount = (outputs) =>
    buildTelemetryPayload({
      ENTITY_KIND: inputs["entity-kind"],
      VERIFY_HOLD: String(
        evaluate(inputs["verify-hold"], { steps: { publish: { outputs } } }),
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
  const payload = buildTelemetryPayload({
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "investigate",
    STAGE: "run-agent-stage",
    CAPABILITY: "investigate",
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
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "investigate",
    STAGE: "run-agent-stage",
    CAPABILITY: "investigate",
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
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "investigate",
    STAGE: "run-agent-stage",
    CAPABILITY: "investigate",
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
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "code-review",
    STAGE: "run-agent-stage",
    CAPABILITY: "code-review",
    TASK_RESULT: "failure",
    FAILURE_CLASS: "rate-limit",
    HANDOFF: "true",
    HANDOFF_REASON: "limit-stop",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
  assert.equal(handoffTrue.handoff, true);
  assert.equal(handoffTrue.handoffReason, "limit-stop");

  const handoffFalse = buildTelemetryPayload({
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "code-review",
    STAGE: "run-agent-stage",
    CAPABILITY: "code-review",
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
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "implement",
    STAGE: "run-agent-stage",
    CAPABILITY: "implement",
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
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "implement",
    STAGE: "run-agent-stage",
    CAPABILITY: "implement",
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
    PIPELINE_NAME: "run-agent-stage",
    TASK_NAME: "implement",
    STAGE: "run-agent-stage",
    CAPABILITY: "implement",
    TASK_RESULT: "success",
    CACHE_CREATION_TOKENS: "-42",
    OTEL_FILE: "/tmp/telemetry/otel.jsonl",
  });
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
  assert.equal(
    payload.runUrl,
    "https://github.com/melodic-software/ci-workflows/actions/runs/99",
  );
  assert.equal(
    payload.entityUrl,
    "https://github.com/melodic-software/ci-workflows/pull/42",
  );
  assert.equal(payload.runner, "Linux");
  assert.equal(payload.provider, "openai");
  assert.equal(payload.harness, "codex-cli");
  assert.equal(payload.workType, "review");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-telemetry-e2e-"));
  try {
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
    const req = createRequire(import.meta.url);
    const mod = req("ajv/dist/2020.js");
    const Ajv2020 = typeof mod === "function" ? mod : mod.default;
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    ajv.addFormat("uri", /^https?:\/\/\S+$/u);
    ajv.addFormat("date-time", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u);
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(
          process.cwd(),
          "schemas",
          "v1",
          "lifecycle-event.schema.json",
        ),
        "utf8",
      ),
    );
    const validate = ajv.compile(schema);
    const events = fs
      .readFileSync(lifecycleFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(events.length, 1);
    assert.equal(validate(events[0]), true, JSON.stringify(validate.errors));
    assert.equal(
      events[0].workItemRef.url,
      "https://github.com/melodic-software/ci-workflows/pull/42",
    );
    assert.equal(
      events[0].runRef.url,
      "https://github.com/melodic-software/ci-workflows/actions/runs/99",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
