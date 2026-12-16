/**
 * Stage a JSON payload for `run-automation-core` `emit-telemetry` from environment variables.
 * Shared across active automation workflows via `publish-stage-telemetry`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

/**
 * Parse an optional non-negative safe integer from an env string.
 * @param {string | undefined} raw
 * @returns {number | null}
 */
function parseNonNegInt(raw) {
  const trimmed = (raw || "").trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Parse an optional non-negative finite number from an env string.
 * @param {string | undefined} raw
 * @returns {number | null}
 */
function parseNonNegNumber(raw) {
  const trimmed = (raw || "").trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function assignTelemetryContextFields(payload, env) {
  const serverUrl =
    (env.GITHUB_SERVER_URL || "").trim().replace(/\/+$/u, "") ||
    "https://github.com";
  const repo = (env.GITHUB_REPOSITORY || "").trim();
  const repoBase = repo ? `${serverUrl}/${repo}` : serverUrl;
  const runId = encodeURIComponent((env.RUN_ID || "1").trim() || "1");
  const defaultRunUrl = `${repoBase}/actions/runs/${runId}`;
  const runUrl = (env.RUN_URL || "").trim() || defaultRunUrl;
  if (runUrl) {
    payload.runUrl = runUrl;
  }

  const explicitEntityUrl = (env.ENTITY_URL || "").trim();
  const entityId = (env.ENTITY_ID || "").trim();
  const entityKind = (env.ENTITY_KIND || "").trim();
  let derivedEntityUrl = explicitEntityUrl;
  if (!derivedEntityUrl) {
    if (entityId && entityKind === "pr") {
      derivedEntityUrl = `${repoBase}/pull/${encodeURIComponent(entityId)}`;
    } else if (entityId && entityKind === "issue") {
      derivedEntityUrl = `${repoBase}/issues/${encodeURIComponent(entityId)}`;
    } else {
      derivedEntityUrl = runUrl;
    }
  }
  if (derivedEntityUrl) {
    payload.entityUrl = derivedEntityUrl;
  }

  for (const [envKey, prop] of [
    ["RUNNER_OS", "runner"],
    ["WORK_TYPE", "workType"],
    ["PROVIDER", "provider"],
    ["PROVIDER_SYSTEM", "providerSystem"],
    ["HARNESS", "harness"],
  ]) {
    const val = (env[envKey] || "").trim();
    if (val) {
      payload[prop] = val;
    }
  }
}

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
  const durationMs = parseNonNegInt(env.DURATION_MS);
  const inputTokens = parseNonNegInt(env.INPUT_TOKENS);
  const outputTokens = parseNonNegInt(env.OUTPUT_TOKENS);
  const cacheReadTokens = parseNonNegInt(env.CACHE_READ_TOKENS);
  const cacheCreationTokens = parseNonNegInt(env.CACHE_CREATION_TOKENS);
  const costUsd = parseNonNegNumber(env.COST_USD);
  const harnessProblems = parseNonNegInt(env.HARNESS_PROBLEMS);
  const rawResult = (env.TASK_RESULT || "failure").trim();
  const taskResult =
    rawResult === "success" ||
    rawResult === "skipped" ||
    rawResult === "cancelled"
      ? rawResult
      : "failure";

  const stage = env.STAGE || "automation";
  const capability = (env.CAPABILITY || env.LANE || env.STAGE || stage).trim();
  const payload = {
    pipelineName: env.PIPELINE_NAME || "automation",
    taskName: env.TASK_NAME || capability || "stage",
    stage,
    capability,
    taskResult,
    parentTraceparent: env.PARENT_TRACEPARENT || "",
    runId: env.RUN_ID || "1",
    runAttempt: env.RUN_ATTEMPT || "1",
    job: env.JOB_ID || "",
    otelOutputFile: env.OTEL_FILE || "",
  };

  const legId = (env.LEG_ID || "").trim();
  const partitionId = (env.PARTITION_ID || "").trim();
  if (legId) {
    payload.legId = legId;
  }
  if (partitionId) {
    payload.partitionId = partitionId;
  } else if (legId) {
    payload.partitionId = legId;
  }
  if (env.GITHUB_REPOSITORY) {
    payload.repository = env.GITHUB_REPOSITORY;
  }
  if (env.FAILURE_CLASS) {
    payload.failureClass = env.FAILURE_CLASS;
  } else if (env.PIPELINE_NAME === "run-agent-stage") {
    payload.failureClass = null;
  }
  const rawHandoff = (env.HANDOFF || "").trim();
  if (rawHandoff === "true") {
    payload.handoff = true;
  } else if (rawHandoff === "false") {
    payload.handoff = false;
  }
  const handoffReason = (env.HANDOFF_REASON || "").trim();
  if (handoffReason) {
    payload.handoffReason = handoffReason;
  }
  const fallbackReason = (env.FALLBACK_REASON || "").trim();
  if (fallbackReason) {
    payload.fallbackReason = fallbackReason;
  }
  const stopReason = (env.STOP_REASON || "").trim();
  if (stopReason) {
    payload.stopReason = stopReason;
  }
  if (env.ENTITY_KIND) {
    payload.entityKind = env.ENTITY_KIND;
  }
  if (env.ENTITY_ID) {
    payload.entityId = env.ENTITY_ID;
  }
  assignTelemetryContextFields(payload, env);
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
  if (env.EFFORT && env.EFFORT.trim() !== "") {
    payload.effort = env.EFFORT.trim();
  }
  if (durationMs !== null) {
    payload.durationMs = durationMs;
  }
  if (inputTokens !== null) {
    payload.inputTokens = inputTokens;
  }
  if (outputTokens !== null) {
    payload.outputTokens = outputTokens;
  }
  if (cacheReadTokens !== null) {
    payload.cacheReadTokens = cacheReadTokens;
  }
  if (cacheCreationTokens !== null) {
    payload.cacheCreationTokens = cacheCreationTokens;
  }
  if (costUsd !== null) {
    payload.costUsd = costUsd;
  }
  if (harnessProblems !== null) {
    payload.harnessProblems = harnessProblems;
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
  if (env.LIFECYCLE_FILE) {
    payload.lifecycleOutputFile = env.LIFECYCLE_FILE;
  }
  if (env.ROLLUP_FILE) {
    payload.rollupOutputFile = env.ROLLUP_FILE;
  }

  return payload;
}

const escapeCommandData = (text) =>
  text.replace(/%/gu, "%25").replace(/\r/gu, "%0D").replace(/\n/gu, "%0A");

/**
 * The lane-outcome annotation (docs/lane-outcome.md) for this leg, built by
 * report-lane-outcome's record writer from the same inputs as the payload.
 * Empty when `LANE_RECORD` is `false` or the leg names no Claude credential.
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {string}
 */
export function laneRecordLine(env) {
  if ((env.LANE_RECORD || "").trim() === "false") return "";
  const { laneReport, MODEL_PATTERN, recordText, runContext } = createRequire(
    import.meta.url,
  )("../report-lane-outcome/classify.cjs");
  const laneId = (env.CAPABILITY || env.LANE || env.STAGE || "").trim();
  const credential = (env.CREDENTIAL || "").trim();
  const outcome = (env.TASK_RESULT || "").trim() || "failure";
  const failureClass = (env.FAILURE_CLASS || "").trim();
  const usage = Object.fromEntries(
    [
      ["input", parseNonNegInt(env.INPUT_TOKENS)],
      ["output", parseNonNegInt(env.OUTPUT_TOKENS)],
      ["cacheRead", parseNonNegInt(env.CACHE_READ_TOKENS)],
      ["cacheCreation", parseNonNegInt(env.CACHE_CREATION_TOKENS)],
    ].filter(([, value]) => value !== null),
  );
  const run = {
    turns: parseNonNegInt(env.TURNS),
    durationMs: parseNonNegInt(env.DURATION_MS),
    costUsd: parseNonNegNumber(env.COST_USD),
    models: (env.MODELS || "")
      .split(",")
      .map((s) => s.trim())
      .filter((model) => MODEL_PATTERN.test(model)),
    usage: Object.keys(usage).length > 0 ? usage : null,
  };
  const { record } = laneReport(run, {
    laneId,
    outcome,
    failureClass,
    recordClass: failureClass || (outcome === "success" ? "" : "other"),
    maxTurns: (env.MAX_TURNS || "").trim(),
    credential,
    fallbackReason: (env.FALLBACK_REASON || "").trim(),
    handoff: (env.HANDOFF || "").trim(),
    context: runContext({
      runId: env.RUN_ID || "",
      runAttempt: env.RUN_ATTEMPT || "",
      job: env.JOB_ID || "",
      laneId,
      credential,
      budgetDir: env.API_BUDGET_DIR || "",
      parentTraceparent: env.PARENT_TRACEPARENT || "",
    }),
  });
  if (record === null) return "";
  const level =
    record.outcome === "success" ||
    record.outcome === "skip" ||
    record.handoff === true
      ? "notice"
      : "warning";
  return `::${level}::${escapeCommandData(`${laneId} leg recorded. ${recordText(record)}`)}`;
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
  const lifecycleFile = process.env.LIFECYCLE_FILE || "";
  if (lifecycleFile) {
    mkdirSync(path.dirname(lifecycleFile), { recursive: true });
  }
  mkdirSync(path.dirname(payloadFile), { recursive: true });
  writeFileSync(
    payloadFile,
    JSON.stringify(buildTelemetryPayload(process.env)),
    "utf8",
  );
  let recordLine = "";
  try {
    recordLine = laneRecordLine(process.env);
  } catch (error) {
    recordLine = `::warning::${escapeCommandData(`publish-stage-telemetry wrote no lane record: ${error.name}: ${error.message}`)}`;
  }
  if (recordLine !== "") process.stdout.write(`${recordLine}\n`);
}
