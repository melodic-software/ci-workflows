/**
 * Stage a JSON payload for `run-factory-core` `emit-telemetry` from environment variables.
 * Shared across `_agent-leg.yml` and `factory-pr-pipeline.yml` via `publish-stage-telemetry`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

/**
 * Build a redacted `emit-telemetry` JSON payload from composite-action env inputs.
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {Record<string, unknown>}
 */
export function buildTelemetryPayload(env) {
  const models = (env.MODELS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const turns = Number.parseInt(env.TURNS || "", 10);
  const maxTurns = Number.parseInt(env.MAX_TURNS || "", 10);
  const rawResult = (env.TASK_RESULT || "failure").trim();
  const taskResult =
    rawResult === "success" ||
    rawResult === "skipped" ||
    rawResult === "cancelled"
      ? rawResult
      : "failure";

  /** @type {Record<string, unknown>} */
  const payload = {
    pipelineName: env.PIPELINE_NAME || "factory",
    taskName: env.TASK_NAME || env.LANE || "stage",
    stage: env.STAGE || "factory",
    lane: env.LANE || env.STAGE || "factory",
    taskResult,
    parentTraceparent: env.PARENT_TRACEPARENT || "",
    runId: env.RUN_ID || "1",
    runAttempt: env.RUN_ATTEMPT || "1",
    job: env.JOB_ID || "",
    otelOutputFile: env.OTEL_FILE || "",
  };

  if (env.FAILURE_CLASS) {
    payload.failureClass = env.FAILURE_CLASS;
  } else if (env.PIPELINE_NAME === "agent-leg") {
    payload.failureClass = null;
  }
  if (env.ENTITY_KIND) {
    payload.entityKind = env.ENTITY_KIND;
  }
  if (env.ENTITY_ID) {
    payload.entityId = env.ENTITY_ID;
  }
  if (env.CREDENTIAL) {
    payload.credentialSecretName = env.CREDENTIAL;
  }
  if (models.length > 0) {
    payload.models = models;
  }
  if (Number.isFinite(turns)) {
    payload.turns = turns;
  }
  if (Number.isFinite(maxTurns)) {
    payload.maxTurns = maxTurns;
  }
  if (
    env.ENTITY_KIND === "pr" ||
    env.VERIFY_HOLD === "true" ||
    env.VERIFY_HOLD === "false"
  ) {
    payload.kpiEvents = [
      {
        kind: "pr-ci-hold",
        holdCount: env.VERIFY_HOLD === "true" ? 1 : 0,
        recheckCount: 0,
      },
    ];
  }
  if (env.ROLLUP_FILE) {
    payload.rollupOutputFile = env.ROLLUP_FILE;
  }

  return payload;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const payloadFile = process.env.PAYLOAD_FILE || "";
  if (!payloadFile) {
    throw new Error("PAYLOAD_FILE is required");
  }
  const otelFile = process.env.OTEL_FILE || "";
  if (otelFile) {
    mkdirSync(path.dirname(otelFile), { recursive: true });
  }
  mkdirSync(path.dirname(payloadFile), { recursive: true });
  writeFileSync(
    payloadFile,
    JSON.stringify(buildTelemetryPayload(process.env)),
    "utf8",
  );
}
