/**
 * Trace-context derivation and OTel telemetry emission subcommands for `run-automation-core`.
 */

import process from "node:process";

import {
  computeKpiRollup,
  formatKpiRollupNdjson,
  type KpiRunSample,
  renderKpiRollupMarkdown,
} from "#automation-core/capabilities/telemetry-analysis";
import { sanitizeJudgeProvenance } from "#automation-core/presentation";
import {
  appendJsonlRecord,
  appendLifecycleEventJsonl,
  buildAutomationSpanAttributes,
  buildLifecycleEvent,
  buildOtlpSpanRecord,
  exportOtlpPayload,
  sanitizeClosedToken,
} from "#automation-core/telemetry";
import {
  asWorkItemId,
  CAPABILITY_TIERS,
  type CapabilityTier,
  EFFORT_LEVELS,
  FAILURE_CLASSES,
  type FailureClass,
  inferWorkTypeForStage,
  type LifecycleEventStatus,
  ROUTING_ENFORCEMENTS,
  STOP_REASONS,
  type StopReason,
} from "#automation-core/types";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readOptionalPayload } from "./shared.ts";
import {
  normalizeExtraKpiSample,
  normalizeTelemetryMetrics,
  resolveScopedTrace,
  resolveTelemetryProviderAndHarness,
  resolveTelemetryUrls,
  stringField,
  toKpiStatus,
} from "./telemetry-helpers.ts";

function handleDeriveTraceContext(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { trace, parentSpanId } = resolveScopedTrace(ctx, payload, false);
  const startTimeMs = String(Date.now());
  return {
    outputs: {
      "result-json": JSON.stringify({ ...trace, parentSpanId, startTimeMs }),
      traceparent: trace.traceparent,
      "trace-id": trace.traceId,
      "span-id": trace.spanId,
      "parent-span-id": parentSpanId,
      "start-time-ms": startTimeMs,
    },
    summaryMarkdown: "",
  };
}

async function handleEmitTelemetry(
  ctx: CommandExecutionContext,
): Promise<CommandResult> {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const {
    runId,
    runAttempt,
    stage,
    capability,
    legId,
    partitionId,
    trace,
    parentSpanId,
  } = resolveScopedTrace(ctx, payload, true);

  const entityKind = stringField(
    payload.entityKind,
    ctx.entityKind || process.env.AUTOMATION_ENTITY_KIND || "",
  ).trim();
  const entityId = stringField(
    payload.entityId,
    ctx.entityId || process.env.AUTOMATION_ENTITY_ID || "",
  ).trim();
  const credentialSecretName = (
    stringField(payload.credentialSecretName) || stringField(payload.credential)
  ).trim();

  const rawResult = stringField(payload.taskResult, "success");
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

  const metrics = normalizeTelemetryMetrics(payload, credentialSecretName);
  const {
    harness,
    provider: providerId,
    genAiSystem,
  } = resolveTelemetryProviderAndHarness({
    explicitProvider: stringField(payload.provider),
    explicitProviderSystem: stringField(payload.providerSystem),
    explicitHarness: stringField(payload.harness),
    primaryModel: metrics.primaryModel,
    credentialSecretName,
  });
  const workType = inferWorkTypeForStage(
    capability || stage,
    stringField(payload.workType),
  );
  const capabilityTier: CapabilityTier = sanitizeClosedToken(
    payload.capabilityTier,
    CAPABILITY_TIERS,
    "balanced",
  );
  const routingEnforcement = sanitizeClosedToken(
    payload.routingEnforcement,
    ROUTING_ENFORCEMENTS,
    "catalog-enforced",
  );
  const stopReason: StopReason = sanitizeClosedToken(
    payload.stopReason,
    STOP_REASONS,
    taskResult === "cancelled" ? "cancelled" : "completed",
  );
  const rawFailureClass = stringField(payload.failureClass).trim();
  const failureClass: FailureClass | undefined = rawFailureClass
    ? sanitizeClosedToken(rawFailureClass, FAILURE_CLASSES, "other")
    : undefined;

  const effort = EFFORT_LEVELS.find((level) => level === payload.effort);

  const repository =
    stringField(payload.repository).trim() ||
    process.env.GITHUB_REPOSITORY ||
    "unknown/repo";

  const attrs = buildAutomationSpanAttributes({
    capability,
    stage,
    harness,
    provider: providerId,
    workType,
    capabilityTier,
    routingEnforcement,
    stopReason,
    status: toKpiStatus(taskResult),
    ...(failureClass !== undefined ? { failureClass } : {}),
    ...(credentialSecretName ? { credentialRef: credentialSecretName } : {}),
    runId,
    model: metrics.primaryModel,
    responseModel:
      metrics.outputTokens > 0 ? metrics.effectiveModels[0] : undefined,
    genAiSystem,
    turnsUsed: metrics.turnsUsed,
    ...(metrics.maxTurns !== undefined ? { maxTurns: metrics.maxTurns } : {}),
    durationMs,
    ...(metrics.costUsd !== undefined ? { costUsd: metrics.costUsd } : {}),
    inputTokens: metrics.inputTokens,
    outputTokens: metrics.outputTokens,
    ...(metrics.cacheReadTokens !== undefined
      ? { cacheReadTokens: metrics.cacheReadTokens }
      : {}),
    ...(metrics.cacheWriteTokens !== undefined
      ? { cacheWriteTokens: metrics.cacheWriteTokens }
      : {}),
    ...(entityKind ? { entityKind } : {}),
    ...(entityId ? { entityId } : {}),
    ...(repository !== "unknown/repo" ? { repository } : {}),
    ...(metrics.harnessProblemsCount !== undefined
      ? { harnessProblemsCount: metrics.harnessProblemsCount }
      : {}),
  });

  const spanRecord = buildOtlpSpanRecord({
    traceparent: trace.traceparent,
    ...(parentSpanId ? { parentSpanId } : {}),
    spanName: `automation.${stage}.${capability}`,
    startTimeUnixNano: startNs,
    endTimeUnixNano: endNs,
    statusCode: taskResult === "failure" ? "ERROR" : "OK",
    attributes: attrs,
  });

  const recordedAt = new Date(endMs).toISOString();
  const stageOutcome =
    taskResult === "skipped"
      ? "skip"
      : taskResult === "cancelled"
        ? "cancellation"
        : taskResult;
  const fallbackReason = stringField(payload.fallbackReason).trim();
  const baseRef = stringField(payload.baseRef).trim();
  const handoffReason = stringField(payload.handoffReason).trim();
  const lifecycleStatus: LifecycleEventStatus =
    stageOutcome === "success" || stageOutcome === "skip"
      ? "completed"
      : payload.handoff === true
        ? "handed-off"
        : stageOutcome === "cancellation"
          ? "cancelled"
          : "failed";
  const { runUrl, entityUrl } = resolveTelemetryUrls({
    repository,
    runId,
    entityKind,
    entityId,
    serverUrl: stringField(
      payload.serverUrl,
      process.env.GITHUB_SERVER_URL || "",
    ),
    explicitRunUrl: stringField(payload.runUrl),
    explicitEntityUrl: stringField(payload.entityUrl),
  });

  const judgeProvenance = sanitizeJudgeProvenance(payload.judgeProvenance);

  const outcomeEvent = buildLifecycleEvent({
    eventType:
      stageOutcome === "success" || stageOutcome === "skip"
        ? "stage.completed"
        : "stage.failed",
    timestamp: recordedAt,
    traceparent: trace.traceparent,
    repository,
    stage,
    status: lifecycleStatus,
    ...(entityKind === "issue" && entityId !== ""
      ? {
          workItemRef: {
            provider: "github",
            id: asWorkItemId(entityId),
            url: entityUrl,
          },
        }
      : {}),
    ...(entityKind === "pr" && entityId !== ""
      ? { deepLinks: [{ label: `PR #${entityId}`, url: entityUrl }] }
      : {}),
    runRef: {
      id: runId,
      url: runUrl,
      runner: stringField(payload.runner, process.env.RUNNER_OS || "linux"),
      attempt: runAttempt,
    },
    dispatchMetadata: {
      capability,
      ...(partitionId ? { partitionId } : {}),
      ...(legId ? { legId } : {}),
      outcome: stageOutcome,
      ...(failureClass !== undefined ? { failureClass } : {}),
      ...(typeof payload.handoff === "boolean"
        ? { handoff: payload.handoff }
        : {}),
      ...(handoffReason ? { handoffReason } : {}),
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(typeof payload.stopReason === "string" && payload.stopReason.trim()
        ? { stopReason: payload.stopReason.trim() }
        : {}),
      ...(entityKind ? { entityKind } : {}),
      ...(entityId ? { entityId } : {}),
      ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(metrics.hasUsage
        ? {
            usage: {
              inputTokens: metrics.inputTokens,
              outputTokens: metrics.outputTokens,
              cacheReadTokens: metrics.cacheReadTokens ?? 0,
              cacheCreationTokens: metrics.cacheWriteTokens ?? 0,
            },
          }
        : {}),
      ...(metrics.costUsd !== undefined ? { costUsd: metrics.costUsd } : {}),
      ...(metrics.hasTurns ? { turns: metrics.turnsUsed } : {}),
      ...(metrics.maxTurns !== undefined ? { maxTurns: metrics.maxTurns } : {}),
      ...(effort ? { effort } : {}),
      ...(metrics.effectiveModels.length > 0
        ? { models: metrics.effectiveModels }
        : {}),
      ...(metrics.sanitizedCredential
        ? { credential: metrics.sanitizedCredential }
        : {}),
      ...(metrics.harnessProblemsCount !== undefined
        ? { harnessProblemsCount: metrics.harnessProblemsCount }
        : {}),
      runId,
      runAttempt,
    },
  });

  const baseSample: KpiRunSample = {
    runId,
    stageId: stage,
    status: toKpiStatus(taskResult),
    durationMs,
    costUsd: metrics.costUsd ?? 0,
    inputTokens: metrics.inputTokens,
    outputTokens: metrics.outputTokens,
    cacheReadTokens: metrics.cacheReadTokens ?? 0,
  };
  const extraSamples = Array.isArray(payload.kpiEvents)
    ? payload.kpiEvents
        .map((e) => normalizeExtraKpiSample(e, runId, stage))
        .filter((s): s is KpiRunSample => s !== null)
    : [];
  const rollup = computeKpiRollup([baseSample, ...extraSamples], {
    startIso: recordedAt,
    endIso: recordedAt,
  });

  if (
    typeof payload.otelOutputFile === "string" &&
    payload.otelOutputFile !== ""
  ) {
    await appendJsonlRecord(payload.otelOutputFile, spanRecord);
    await appendJsonlRecord(payload.otelOutputFile, outcomeEvent);
  }
  if (
    typeof payload.lifecycleOutputFile === "string" &&
    payload.lifecycleOutputFile !== ""
  ) {
    await appendLifecycleEventJsonl(payload.lifecycleOutputFile, outcomeEvent);
  }
  if (
    typeof payload.rollupOutputFile === "string" &&
    payload.rollupOutputFile !== ""
  ) {
    await appendJsonlRecord(
      payload.rollupOutputFile,
      JSON.parse(formatKpiRollupNdjson(rollup)) as unknown,
    );
  }

  const exportResult =
    typeof payload.otlpEndpoint === "string" &&
    payload.otlpEndpoint.trim() !== ""
      ? await exportOtlpPayload({
          endpoint: payload.otlpEndpoint.trim(),
          payload: spanRecord,
        })
      : { ok: true, skipped: true };

  return {
    outputs: {
      "result-json": JSON.stringify({
        trace,
        span: spanRecord,
        lifecycleEvent: outcomeEvent,
        rollup,
        otlpExport: exportResult,
      }),
      traceparent: trace.traceparent,
      "trace-id": trace.traceId,
      "span-id": trace.spanId,
      "parent-span-id": parentSpanId,
    },
    summaryMarkdown: renderKpiRollupMarkdown(rollup),
  };
}

export const TELEMETRY_SYNC_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["derive-trace-context", handleDeriveTraceContext]];

export const TELEMETRY_ASYNC_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => Promise<CommandResult>,
][] = [["emit-telemetry", handleEmitTelemetry]];
