import process from "node:process";

import {
  computeKpiRollup,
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
  EFFORT_LEVELS,
  FAILURE_CLASSES,
  inferWorkTypeForStage,
  type LifecycleEventStatus,
  MODEL_LEVELS,
  type ModelLevel,
  omitUndefined,
  ROUTING_ENFORCEMENTS,
  STOP_REASONS,
  type StopReason,
} from "#automation-core/types";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { ciSpanAttributes } from "./ci-span-attributes.ts";
import { nonEmptyString, pickFields, readTrimmedString } from "./payload.ts";
import { readOptionalPayload } from "./shared.ts";
import {
  normalizeExtraKpiSample,
  normalizeTelemetryMetrics,
  readStartCounts,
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

type Payload = Readonly<Record<string, unknown>>;

const UNKNOWN_REPOSITORY = "unknown/repo";

const STAGE_OUTCOMES = {
  cancelled: "cancellation",
  failure: "failure",
  skipped: "skip",
  success: "success",
} as const;

function readTaskResult(payload: Payload): keyof typeof STAGE_OUTCOMES {
  const raw = stringField(payload.taskResult, "success");
  return raw === "failure" || raw === "skipped" || raw === "cancelled" ? raw : "success";
}

function readTiming(payload: Payload) {
  const numbers = pickFields(payload, "number", ["durationMs", "startTimeMs", "endTimeMs"]);
  const durationMs = Math.max(0, numbers.durationMs ?? 0);
  const endMs = numbers.endTimeMs ?? Date.now();
  const startMs = numbers.startTimeMs ?? Math.max(0, endMs - durationMs);
  return { durationMs, startMs, endMs, recordedAt: new Date(endMs).toISOString() };
}

function readEntity(ctx: CommandExecutionContext, payload: Payload) {
  const { AUTOMATION_ENTITY_KIND = "", AUTOMATION_ENTITY_ID = "" } = process.env;
  return {
    entityKind: stringField(payload.entityKind, ctx.entityKind || AUTOMATION_ENTITY_KIND).trim(),
    entityId: stringField(payload.entityId, ctx.entityId || AUTOMATION_ENTITY_ID).trim(),
  };
}

function readRun(ctx: CommandExecutionContext, payload: Payload) {
  const rawFailureClass = stringField(payload.failureClass).trim();
  const credentialSecretName = (
    stringField(payload.credentialSecretName) || stringField(payload.credential)
  ).trim();
  return {
    ...resolveScopedTrace(ctx, payload, true),
    ...readEntity(ctx, payload),
    ...readTiming(payload),
    repository:
      stringField(payload.repository).trim() || process.env.GITHUB_REPOSITORY || UNKNOWN_REPOSITORY,
    taskResult: readTaskResult(payload),
    failureClass: rawFailureClass
      ? sanitizeClosedToken(rawFailureClass, FAILURE_CLASSES, "other")
      : undefined,
    credentialSecretName,
    metrics: normalizeTelemetryMetrics(payload, credentialSecretName),
  };
}

type TelemetryRun = ReturnType<typeof readRun>;

function readRouting(payload: Payload, run: TelemetryRun) {
  const { harness, provider, genAiSystem } = resolveTelemetryProviderAndHarness({
    explicitProvider: stringField(payload.provider),
    explicitProviderSystem: stringField(payload.providerSystem),
    explicitHarness: stringField(payload.harness),
  });
  const modelLevel: ModelLevel = sanitizeClosedToken(
    payload.modelLevel ?? payload.capabilityTier,
    MODEL_LEVELS,
    "balanced",
  );
  const stopReason: StopReason = sanitizeClosedToken(
    payload.stopReason,
    STOP_REASONS,
    run.taskResult === "cancelled" ? "cancelled" : "completed",
  );
  return {
    harness,
    provider,
    genAiSystem,
    modelLevel,
    stopReason,
    workType: inferWorkTypeForStage(run.capability || run.stage, stringField(payload.workType)),
    routingEnforcement: sanitizeClosedToken(
      payload.routingEnforcement,
      ROUTING_ENFORCEMENTS,
      "catalog-enforced",
    ),
  };
}

function buildRunSpan(payload: Payload, run: TelemetryRun) {
  const { capability, stage, metrics } = run;
  const attributes = buildAutomationSpanAttributes({
    ...readRouting(payload, run),
    capability,
    stage,
    status: toKpiStatus(run.taskResult),
    runId: run.runId,
    model: metrics.primaryModel,
    responseModel: metrics.outputTokens > 0 ? metrics.effectiveModels[0] : undefined,
    turnsUsed: metrics.turnsUsed,
    durationMs: run.durationMs,
    inputTokens: metrics.inputTokens,
    outputTokens: metrics.outputTokens,
    ...omitUndefined({
      failureClass: run.failureClass,
      credentialRef: run.credentialSecretName || undefined,
      maxTurns: metrics.maxTurns,
      costUsd: metrics.costUsd,
      cacheReadTokens: metrics.cacheReadTokens,
      cacheWriteTokens: metrics.cacheWriteTokens,
      entityKind: run.entityKind || undefined,
      entityId: run.entityId || undefined,
      repository: run.repository === UNKNOWN_REPOSITORY ? undefined : run.repository,
      harnessProblemsCount: metrics.harnessProblemsCount,
      harnessProblems: metrics.harnessProblems,
    }),
  });
  return buildOtlpSpanRecord({
    traceparent: run.trace.traceparent,
    ...(run.parentSpanId ? { parentSpanId: run.parentSpanId } : {}),
    spanName: `automation.${stage}.${capability}`,
    startTimeUnixNano: `${Math.trunc(run.startMs)}000000`,
    endTimeUnixNano: `${Math.trunc(run.endMs)}000000`,
    statusCode: run.taskResult === "failure" ? "ERROR" : "OK",
    attributes: { ...attributes, ...ciSpanAttributes(payload, run.runAttempt) },
  });
}

function toLifecycleStatus(payload: Payload, run: TelemetryRun): LifecycleEventStatus {
  if (run.taskResult === "success" || run.taskResult === "skipped") return "completed";
  if (payload.handoff === true) return "handed-off";
  return run.taskResult === "cancelled" ? "cancelled" : "failed";
}

function describeEntity(run: TelemetryRun, url: string) {
  const { entityKind, entityId } = run;
  if (entityId === "") return {};
  if (entityKind === "issue") {
    return { workItemRef: { provider: "github", id: asWorkItemId(entityId), url } };
  }
  return entityKind === "pr" ? { deepLinks: [{ label: `PR #${entityId}`, url }] } : {};
}

function describeUsage(metrics: TelemetryRun["metrics"]) {
  return omitUndefined({
    usage: metrics.hasUsage
      ? {
          inputTokens: metrics.inputTokens,
          outputTokens: metrics.outputTokens,
          cacheReadTokens: metrics.cacheReadTokens ?? 0,
          cacheCreationTokens: metrics.cacheWriteTokens ?? 0,
        }
      : undefined,
    costUsd: metrics.costUsd,
    turns: metrics.hasTurns ? metrics.turnsUsed : undefined,
    maxTurns: metrics.maxTurns,
  });
}

function buildDispatchMetadata(payload: Payload, run: TelemetryRun) {
  const { metrics } = run;
  const readText = (name: string) => stringField(payload[name]).trim() || undefined;
  return {
    capability: run.capability,
    ...omitUndefined({ partitionId: run.partitionId || undefined, legId: run.legId || undefined }),
    outcome: STAGE_OUTCOMES[run.taskResult],
    ...omitUndefined({ failureClass: run.failureClass }),
    ...pickFields(payload, "boolean", ["handoff"]),
    ...omitUndefined({
      handoffReason: readText("handoffReason"),
      fallbackReason: readText("fallbackReason"),
      stopReason: readTrimmedString(payload.stopReason) || undefined,
      entityKind: run.entityKind || undefined,
      entityId: run.entityId || undefined,
      judgeProvenance: sanitizeJudgeProvenance(payload.judgeProvenance),
      baseRef: readText("baseRef"),
    }),
    ...describeUsage(metrics),
    ...omitUndefined({
      subagents: readStartCounts(payload.subagents),
      workflows: readStartCounts(payload.workflows),
      effort: EFFORT_LEVELS.find((level) => level === payload.effort),
      models: metrics.effectiveModels.length > 0 ? metrics.effectiveModels : undefined,
      credential: metrics.sanitizedCredential || undefined,
      harnessProblemsCount: metrics.harnessProblemsCount,
      harnessProblems: metrics.harnessProblems,
    }),
    runId: run.runId,
    runAttempt: run.runAttempt,
  };
}

function buildOutcomeEvent(payload: Payload, run: TelemetryRun) {
  const { repository, runId, entityKind, entityId } = run;
  const { runUrl, entityUrl } = resolveTelemetryUrls({
    repository,
    runId,
    entityKind,
    entityId,
    serverUrl: stringField(payload.serverUrl, process.env.GITHUB_SERVER_URL || ""),
    explicitRunUrl: stringField(payload.runUrl),
    explicitEntityUrl: stringField(payload.entityUrl),
  });
  const status = toLifecycleStatus(payload, run);
  return buildLifecycleEvent({
    eventType: status === "completed" ? "stage.completed" : "stage.failed",
    timestamp: run.recordedAt,
    traceparent: run.trace.traceparent,
    repository,
    stage: run.stage,
    status,
    ...describeEntity(run, entityUrl),
    runRef: {
      id: runId,
      url: runUrl,
      runner: stringField(payload.runner, process.env.RUNNER_OS || "linux"),
      attempt: run.runAttempt,
    },
    dispatchMetadata: buildDispatchMetadata(payload, run),
  });
}

function buildRollup(payload: Payload, run: TelemetryRun) {
  const { runId, stage, metrics, recordedAt } = run;
  const ownSample: KpiRunSample = {
    runId,
    stageId: stage,
    status: toKpiStatus(run.taskResult),
    durationMs: run.durationMs,
    costUsd: metrics.costUsd ?? 0,
    inputTokens: metrics.inputTokens,
    outputTokens: metrics.outputTokens,
    cacheReadTokens: metrics.cacheReadTokens ?? 0,
  };
  const extraSamples = (Array.isArray(payload.kpiEvents) ? payload.kpiEvents : [])
    .map((event) => normalizeExtraKpiSample(event, runId, stage))
    .filter((sample) => sample !== null);
  return computeKpiRollup([ownSample, ...extraSamples], {
    startIso: recordedAt,
    endIso: recordedAt,
  });
}

async function handleEmitTelemetry(ctx: CommandExecutionContext): Promise<CommandResult> {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const run = readRun(ctx, payload);
  const { trace, parentSpanId } = run;
  const span = buildRunSpan(payload, run);
  const lifecycleEvent = buildOutcomeEvent(payload, run);
  const rollup = buildRollup(payload, run);

  const otelOutputFile = nonEmptyString(payload.otelOutputFile);
  if (otelOutputFile !== undefined) {
    await appendJsonlRecord(otelOutputFile, span);
    await appendJsonlRecord(otelOutputFile, lifecycleEvent);
  }
  const lifecycleOutputFile = nonEmptyString(payload.lifecycleOutputFile);
  if (lifecycleOutputFile !== undefined) {
    await appendLifecycleEventJsonl(lifecycleOutputFile, lifecycleEvent);
  }
  const rollupOutputFile = nonEmptyString(payload.rollupOutputFile);
  if (rollupOutputFile !== undefined) {
    await appendJsonlRecord(rollupOutputFile, rollup);
  }

  const endpoint = readTrimmedString(payload.otlpEndpoint);
  const otlpExport =
    endpoint === ""
      ? { ok: true, skipped: true }
      : await exportOtlpPayload({ endpoint, payload: span });

  return {
    outputs: {
      "result-json": JSON.stringify({ trace, span, lifecycleEvent, rollup, otlpExport }),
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
