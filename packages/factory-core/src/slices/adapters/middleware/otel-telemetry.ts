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
} from "../../../shared/otel-telemetry.ts";
import type {
  AgentProviderId,
  AgentUsage,
  FailureClass,
} from "../../../shared/types.ts";
import type {
  AgentMiddleware,
  AgentTelemetryRecord,
} from "../pipeline-types.ts";
import type { HandoffReason } from "./error-classifier.ts";

export const PROVIDER_GEN_AI_SYSTEM: Readonly<Record<AgentProviderId, string>> =
  Object.freeze({
    claude: "anthropic",
    codex: "openai",
    gemini: "google",
    "custom-command": "custom-command",
  });

const ZERO_USAGE: AgentUsage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  contextWindowTokens: null,
});

export interface OtelTelemetryMiddlewareOptions {
  readonly pipelineName?: string;
  readonly lane?: string;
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
    const usage = result.ok ? result.value.usage : ZERO_USAGE;
    const turnsUsed = result.ok ? result.value.turnsUsed : 0;
    const model = ctx.request.model || "";
    const lane = options.lane ?? ctx.providerId;
    const pipelineName = options.pipelineName ?? "agent-adapter";
    const runId = options.runId ?? process.env.GITHUB_RUN_ID ?? "0";
    const runAttempt =
      options.runAttempt ?? process.env.GITHUB_RUN_ATTEMPT ?? "1";
    const handoffReason = ctx.metadata.handoffReason as
      | HandoffReason
      | undefined;

    const attrs = buildFactorySpanAttributes({
      pipelineName,
      taskName: lane,
      runId,
      taskResult: outcome,
      stage: "agent-adapter",
      providerSystem,
      ...(model !== "" ? { model } : {}),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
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
      outcome,
      failureClass,
      traceId: ctx.trace.traceId,
      spanId: ctx.trace.spanId,
      parentSpanId: ctx.trace.parentSpanId,
      runId,
      runAttempt,
      durationMs,
      turns: turnsUsed,
      maxTurns: ctx.request.maxTurns,
      ...(model !== "" ? { models: [model] } : {}),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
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
