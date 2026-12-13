/**
 * Trace-context derivation and OTel telemetry emission subcommands for `run-factory-core`.
 */

import process from "node:process";

import {
  appendJsonlRecord,
  buildFactorySpanAttributes,
  buildLaneOutcomeEvent,
  buildOtlpSpanRecord,
  computeKpiRollup,
  deriveTraceContext,
  exportOtlpPayload,
  formatKpiRollupNdjson,
  renderKpiRollupMarkdown,
} from "#factory-core";
import { readOptionalPayload } from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleDeriveTraceContext(ctx) {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const stage = ctx.stage ?? "";
  const trace = deriveTraceContext({
    parentTraceparent:
      typeof payload.parentTraceparent === "string"
        ? payload.parentTraceparent
        : process.env.FACTORY_TRACEPARENT || "",
    runId:
      typeof payload.runId === "string" || typeof payload.runId === "number"
        ? payload.runId
        : process.env.GITHUB_RUN_ID || "1",
    runAttempt:
      typeof payload.runAttempt === "string" ||
      typeof payload.runAttempt === "number"
        ? payload.runAttempt
        : process.env.GITHUB_RUN_ATTEMPT || "1",
    job:
      typeof payload.job === "string"
        ? payload.job
        : process.env.GITHUB_JOB || "",
    lane: typeof payload.lane === "string" ? payload.lane : stage,
    stage: typeof payload.stage === "string" ? payload.stage : stage,
    entityKind:
      typeof payload.entityKind === "string"
        ? payload.entityKind
        : process.env.FACTORY_ENTITY_KIND || "",
    entityId:
      typeof payload.entityId === "string" ||
      typeof payload.entityId === "number"
        ? payload.entityId
        : process.env.FACTORY_ENTITY_ID || "",
    credentialSecretName:
      typeof payload.credentialSecretName === "string"
        ? payload.credentialSecretName
        : "",
    legId:
      typeof payload.legId === "string"
        ? payload.legId
        : process.env.FACTORY_LEG_ID || "",
  });
  return {
    outputs: {
      "result-json": JSON.stringify(trace),
      traceparent: trace.traceparent,
      "trace-id": trace.traceId,
      "span-id": trace.spanId,
      "parent-span-id": trace.parentSpanId ?? "",
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
async function handleEmitTelemetry(ctx) {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const stage =
    typeof payload.stage === "string" && payload.stage !== ""
      ? payload.stage
      : (ctx.stage ?? "factory");
  const lane =
    typeof payload.lane === "string" && payload.lane !== ""
      ? payload.lane
      : stage;
  const runId =
    typeof payload.runId === "string" || typeof payload.runId === "number"
      ? payload.runId
      : process.env.GITHUB_RUN_ID || "1";
  const runAttempt =
    typeof payload.runAttempt === "string" ||
    typeof payload.runAttempt === "number"
      ? payload.runAttempt
      : process.env.GITHUB_RUN_ATTEMPT || "1";
  const entityKind =
    typeof payload.entityKind === "string"
      ? payload.entityKind
      : process.env.FACTORY_ENTITY_KIND || "";
  const entityId =
    typeof payload.entityId === "string" || typeof payload.entityId === "number"
      ? payload.entityId
      : process.env.FACTORY_ENTITY_ID || "";
  const legId =
    typeof payload.legId === "string"
      ? payload.legId.trim()
      : (process.env.FACTORY_LEG_ID || "").trim();
  const credentialSecretName =
    typeof payload.credentialSecretName === "string" &&
    payload.credentialSecretName.trim() !== ""
      ? payload.credentialSecretName.trim()
      : typeof payload.credential === "string" &&
          payload.credential.trim() !== ""
        ? payload.credential.trim()
        : "";
  const trace = deriveTraceContext({
    parentTraceparent:
      typeof payload.parentTraceparent === "string"
        ? payload.parentTraceparent
        : process.env.FACTORY_TRACEPARENT || "",
    runId,
    runAttempt,
    job:
      typeof payload.job === "string"
        ? payload.job
        : process.env.GITHUB_JOB || "",
    lane,
    stage,
    entityKind,
    entityId,
    credentialSecretName,
    ...(legId ? { legId } : {}),
  });

  const rawResult =
    typeof payload.taskResult === "string" ? payload.taskResult : "success";
  const taskResult =
    rawResult === "failure" ||
    rawResult === "skipped" ||
    rawResult === "cancelled"
      ? rawResult
      : "success";
  const nowMs = Date.now();
  const durationMs =
    typeof payload.durationMs === "number" && payload.durationMs >= 0
      ? payload.durationMs
      : 0;
  const endMs =
    typeof payload.endTimeMs === "number" ? payload.endTimeMs : nowMs;
  const startMs =
    typeof payload.startTimeMs === "number"
      ? payload.startTimeMs
      : Math.max(0, endMs - durationMs);
  const startNs = `${Math.trunc(startMs)}000000`;
  const endNs = `${Math.trunc(endMs)}000000`;

  const modelsList = Array.isArray(payload.models)
    ? payload.models.filter((m) => typeof m === "string" && m.trim() !== "")
    : [];
  const primaryModel =
    typeof payload.model === "string" && payload.model.trim() !== ""
      ? payload.model.trim()
      : (modelsList[0] ?? "");
  const stopReason =
    typeof payload.stopReason === "string" ? payload.stopReason.trim() : "";
  const fallbackReason =
    typeof payload.fallbackReason === "string"
      ? payload.fallbackReason.trim()
      : "";

  const attrs = buildFactorySpanAttributes({
    pipelineName:
      typeof payload.pipelineName === "string"
        ? payload.pipelineName
        : "factory",
    taskName: typeof payload.taskName === "string" ? payload.taskName : lane,
    runId,
    taskResult,
    stage,
    ...(entityKind ? { entityKind } : {}),
    ...(entityId !== "" ? { entityId } : {}),
    ...(typeof payload.providerSystem === "string" && payload.providerSystem
      ? { providerSystem: payload.providerSystem }
      : {}),
    ...(primaryModel ? { model: primaryModel } : {}),
    ...(credentialSecretName ? { credential: credentialSecretName } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(typeof payload.inputTokens === "number"
      ? { inputTokens: payload.inputTokens }
      : {}),
    ...(typeof payload.outputTokens === "number"
      ? { outputTokens: payload.outputTokens }
      : {}),
    ...(typeof payload.cacheReadTokens === "number"
      ? { cacheReadTokens: payload.cacheReadTokens }
      : {}),
    ...(typeof payload.cacheCreationTokens === "number"
      ? { cacheCreationTokens: payload.cacheCreationTokens }
      : {}),
  });
  const spanRecord = buildOtlpSpanRecord({
    traceId: trace.traceId,
    spanId: trace.spanId,
    parentSpanId: trace.parentSpanId,
    name: `factory.${stage}.${lane}`,
    startTimeUnixNano: startNs,
    endTimeUnixNano: endNs,
    status: taskResult === "failure" ? "error" : "ok",
    attributes: attrs,
  });

  const recordedAt = new Date(endMs).toISOString();
  const laneOutcome =
    taskResult === "skipped"
      ? "skip"
      : taskResult === "cancelled"
        ? "cancellation"
        : taskResult;
  const outcomeEvent = buildLaneOutcomeEvent({
    lane,
    stage,
    ...(legId ? { legId } : {}),
    outcome: laneOutcome,
    failureClass:
      typeof payload.failureClass === "string" && payload.failureClass
        ? payload.failureClass
        : null,
    ...(typeof payload.handoff === "boolean"
      ? { handoff: payload.handoff }
      : {}),
    ...(typeof payload.handoffReason === "string" &&
    payload.handoffReason.trim()
      ? { handoffReason: payload.handoffReason.trim() }
      : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(credentialSecretName ? { credential: credentialSecretName } : {}),
    traceId: trace.traceId,
    spanId: trace.spanId,
    parentSpanId: trace.parentSpanId,
    runId,
    runAttempt,
    entityKind: entityKind || null,
    entityId: entityId !== "" ? entityId : null,
    durationMs,
    turns: typeof payload.turns === "number" ? payload.turns : null,
    maxTurns: typeof payload.maxTurns === "number" ? payload.maxTurns : null,
    effort: typeof payload.effort === "string" ? payload.effort : null,
    models: modelsList,
    inputTokens:
      typeof payload.inputTokens === "number" ? payload.inputTokens : null,
    outputTokens:
      typeof payload.outputTokens === "number" ? payload.outputTokens : null,
    cacheReadTokens:
      typeof payload.cacheReadTokens === "number"
        ? payload.cacheReadTokens
        : null,
    cacheCreationTokens:
      typeof payload.cacheCreationTokens === "number"
        ? payload.cacheCreationTokens
        : null,
    costUsd: typeof payload.costUsd === "number" ? payload.costUsd : null,
    harnessProblems:
      typeof payload.harnessProblems === "number"
        ? payload.harnessProblems
        : null,
    recordedAt,
  });

  const extraEvents = Array.isArray(payload.kpiEvents)
    ? payload.kpiEvents.filter(
        (e) => e !== null && typeof e === "object" && !Array.isArray(e),
      )
    : [];
  const rollup = computeKpiRollup([outcomeEvent, ...extraEvents], {
    generatedAt: recordedAt,
  });

  if (
    typeof payload.otelOutputFile === "string" &&
    payload.otelOutputFile !== ""
  ) {
    appendJsonlRecord(payload.otelOutputFile, spanRecord);
    appendJsonlRecord(payload.otelOutputFile, outcomeEvent);
  }
  if (
    typeof payload.rollupOutputFile === "string" &&
    payload.rollupOutputFile !== ""
  ) {
    appendJsonlRecord(
      payload.rollupOutputFile,
      JSON.parse(formatKpiRollupNdjson(rollup)),
    );
  }

  const exportResult = await exportOtlpPayload(spanRecord, {
    ...(typeof payload.otlpEndpoint === "string"
      ? { endpoint: payload.otlpEndpoint }
      : {}),
  });

  return {
    outputs: {
      "result-json": JSON.stringify({
        trace,
        span: spanRecord,
        laneOutcome: outcomeEvent,
        rollup,
        otlpExport: exportResult,
      }),
      traceparent: trace.traceparent,
      "trace-id": trace.traceId,
      "span-id": trace.spanId,
      "parent-span-id": trace.parentSpanId ?? "",
    },
    summaryMarkdown: renderKpiRollupMarkdown(rollup),
  };
}

export const TELEMETRY_SYNC_COMMANDS = [
  ["derive-trace-context", handleDeriveTraceContext],
];

export const TELEMETRY_ASYNC_COMMANDS = [
  ["emit-telemetry", handleEmitTelemetry],
];
