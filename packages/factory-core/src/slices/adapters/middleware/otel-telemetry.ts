/**
 * OpenTelemetry middleware (`withOtelTelemetry`):
 * Emits uniform structured OTLP span records and `lane-outcome` JSONL telemetry events
 * across ALL 4 providers (`claude`, `codex`, `gemini`, `custom-command`).
 */

import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  buildFactorySpanAttributes,
  buildLaneOutcomeEvent,
  buildOtlpSpanRecord,
} from "#shared/otel-telemetry.ts";
import type { AgentUsage, FailureClass } from "#shared/types.ts";
import type {
  AgentMiddleware,
  AgentTelemetryRecord,
} from "../pipeline-types.ts";
import { PROVIDER_GEN_AI_SYSTEM } from "../provider-catalog.ts";
import type { HandoffReason } from "./error-classifier.ts";

export { PROVIDER_GEN_AI_SYSTEM };

const ZERO_USAGE: AgentUsage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  contextWindowTokens: null,
});

export interface OtelTelemetryMiddlewareOptions {
  readonly pipelineName?: string;
  readonly lane?: string;
  readonly legId?: string;
  readonly runId?: string | number;
  readonly runAttempt?: string | number;
  readonly otelOutputFile?: string;
  readonly onTelemetry?: (record: AgentTelemetryRecord) => void;
  readonly now?: () => number;
}

/**
 * Compose uniform OTel span & `lane-outcome` emission across all agent adapters.
 * Never embeds raw prompts or credentials; telemetry sink failures never alter adapter outcomes.
 */
export function withOtelTelemetry(
  options: OtelTelemetryMiddlewareOptions = {},
): AgentMiddleware {
  const now = options.now ?? Date.now;

  return async function otelTelemetryMiddleware(ctx, next) {
    const startMs = ctx.trace.startTimeMs || now();
    const result = await next(ctx);
    const endMs = now();
    const durationMs = Math.max(0, endMs - startMs);
    ctx.trace.endTimeMs = endMs;
    ctx.trace.durationMs = durationMs;

    const providerSystem =
      PROVIDER_GEN_AI_SYSTEM[ctx.providerId] ?? ctx.providerId;
    const outcome = result.ok ? "success" : "failure";
    const failureClass: FailureClass | null = result.ok
      ? null
      : result.error.code;
    const usage = result.ok
      ? result.value.usage
      : (ctx.parsedStream?.usage ?? ZERO_USAGE);
    const turnsUsed = result.ok
      ? result.value.turnsUsed
      : ((ctx.metadata.turnsUsed as number | undefined) ?? 0);
    const model = ctx.request.model || "";
    const lane = options.lane ?? ctx.providerId;
    const pipelineName = options.pipelineName ?? "agent-adapter";
    const runId = options.runId ?? process.env.GITHUB_RUN_ID ?? "0";
    const runAttempt =
      options.runAttempt ?? process.env.GITHUB_RUN_ATTEMPT ?? "1";
    const handoffReason =
      (ctx.metadata.handoffReason as HandoffReason | undefined) ??
      (result.ok ? result.value.handoffReason : undefined);
    const handoff =
      typeof ctx.metadata.handoff === "boolean"
        ? ctx.metadata.handoff
        : handoffReason !== undefined
          ? true
          : undefined;
    const legId = (
      options.legId ??
      (typeof ctx.metadata.legId === "string"
        ? ctx.metadata.legId
        : undefined) ??
      process.env.FACTORY_LEG_ID ??
      ""
    ).trim();
    const credential = ctx.request.credential.secretName;
    const costUsd =
      (result.ok ? result.value.costUsd : undefined) ??
      (typeof ctx.metadata.costUsd === "number"
        ? ctx.metadata.costUsd
        : undefined) ??
      ctx.parsedStream?.costUsd ??
      null;
    const cacheCreationTokens =
      typeof ctx.metadata.cacheCreationTokens === "number"
        ? ctx.metadata.cacheCreationTokens
        : ctx.parsedStream?.cacheCreationTokens;
    const stopReason =
      (typeof ctx.metadata.stopReason === "string"
        ? ctx.metadata.stopReason
        : undefined) ??
      ctx.parsedStream?.stopReason ??
      undefined;
    const modelsUsed =
      (ctx.metadata.modelsUsed as readonly string[] | undefined) ?? [];
    const transcriptPath =
      (ctx.metadata.transcriptPath as string | undefined) ??
      (result.ok ? result.value.transcriptPath : undefined);
    const executionFilePath =
      (ctx.metadata.executionFilePath as string | undefined) ??
      (result.ok ? result.value.executionFilePath : undefined);
    const executionFileClean =
      (ctx.metadata.executionFileClean as boolean | undefined) ?? false;
    const logFile = ctx.metadata.logFile as string | undefined;
    const otelFile = ctx.metadata.otelFile as string | undefined;
    const sealedTranscriptPath = ctx.metadata.sealedTranscriptPath as
      | string
      | undefined;
    const sealedOtelPath = ctx.metadata.sealedOtelPath as string | undefined;
    const resetsAt =
      (ctx.metadata.resetsAt as string | null | undefined) ?? null;
    const telemetryWarning = ctx.metadata.telemetryWarning as
      | string
      | undefined;
    const artifacts = Object.freeze({
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(executionFilePath ? { executionFilePath } : {}),
      executionFileClean,
      ...(logFile ? { logFile } : {}),
      ...(otelFile ? { otelFile } : {}),
      ...(sealedTranscriptPath ? { sealedTranscriptPath } : {}),
      ...(sealedOtelPath ? { sealedOtelPath } : {}),
      modelsUsed,
      resetsAt,
      ...(telemetryWarning ? { telemetryWarning } : {}),
    });

    const effectiveModels =
      modelsUsed.length > 0 ? modelsUsed : model !== "" ? [model] : [];
    const attrs = buildFactorySpanAttributes({
      pipelineName,
      taskName: lane,
      runId,
      taskResult: outcome,
      stage: "agent-adapter",
      providerSystem,
      ...(model !== "" ? { model } : {}),
      ...(credential !== "" ? { credential } : {}),
      ...(stopReason ? { stopReason } : {}),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      ...(typeof cacheCreationTokens === "number"
        ? { cacheCreationTokens }
        : {}),
    });
    const spanRecord = buildOtlpSpanRecord({
      traceId: ctx.trace.traceId,
      spanId: ctx.trace.spanId,
      parentSpanId: ctx.trace.parentSpanId,
      name: `factory.adapter.${ctx.providerId}`,
      startTimeUnixNano: `${Math.trunc(startMs)}000000`,
      endTimeUnixNano: `${Math.trunc(endMs)}000000`,
      status: outcome === "success" ? "ok" : "error",
      attributes: attrs,
    });
    const laneOutcomeEvent = buildLaneOutcomeEvent({
      lane,
      stage: "agent-adapter",
      ...(legId !== "" ? { legId } : {}),
      outcome,
      failureClass,
      ...(handoff !== undefined ? { handoff } : {}),
      ...(handoffReason !== undefined ? { handoffReason } : {}),
      ...(stopReason ? { stopReason } : {}),
      ...(credential !== "" ? { credential } : {}),
      traceId: ctx.trace.traceId,
      spanId: ctx.trace.spanId,
      parentSpanId: ctx.trace.parentSpanId,
      runId,
      runAttempt,
      durationMs,
      turns: turnsUsed,
      maxTurns: ctx.request.maxTurns,
      ...(ctx.request.effort ? { effort: ctx.request.effort } : {}),
      ...(effectiveModels.length > 0 ? { models: effectiveModels } : {}),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      ...(typeof cacheCreationTokens === "number"
        ? { cacheCreationTokens }
        : {}),
      ...(typeof costUsd === "number" ? { costUsd } : {}),
      recordedAt: new Date(endMs).toISOString(),
    });

    const record: AgentTelemetryRecord = Object.freeze({
      providerId: ctx.providerId,
      providerSystem,
      traceId: ctx.trace.traceId,
      spanId: ctx.trace.spanId,
      parentSpanId: ctx.trace.parentSpanId,
      traceparent: ctx.trace.traceparent,
      startTimeMs: startMs,
      endTimeMs: endMs,
      durationMs,
      outcome,
      failureClass,
      ...(handoffReason !== undefined ? { handoffReason } : {}),
      model,
      turnsUsed,
      usage,
      artifacts,
      spanRecord,
      laneOutcomeEvent,
    });
    ctx.telemetry = record;

    const outputFile =
      options.otelOutputFile ?? process.env.FACTORY_ADAPTER_OTEL_FILE ?? "";
    if (outputFile !== "") {
      try {
        mkdirSync(path.dirname(outputFile), { recursive: true });
        appendFileSync(
          outputFile,
          `${JSON.stringify(spanRecord)}\n${JSON.stringify(laneOutcomeEvent)}\n`,
          "utf8",
        );
      } catch {
        void 0;
      }
    }
    if (options.onTelemetry !== undefined) {
      try {
        options.onTelemetry(record);
      } catch {
        void 0;
      }
    }

    return result;
  };
}
