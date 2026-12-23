/**
 * Step 3 middleware: builds `automation.*` + `cicd.*` + `gen_ai.*` OTLP/JSON span payload,
 * writes `otel.jsonl`, and optionally exports over SSRF-validated OTLP HTTP.
 */

import path from "node:path";
import {
  buildAutomationSpanAttributes,
  buildOtlpSpanRecord,
  deriveTraceContext,
  exportOtlpPayload,
} from "#shared/telemetry/index.ts";
import { PROVIDER_GEN_AI_SYSTEM } from "../provider-catalog.ts";
import { writeIsolatedOutputFile } from "../security.ts";
import { emptyAgentUsage } from "../stream-metadata.ts";
import type { ExecutionMiddleware } from "./types.ts";

export const withOtelTelemetry: ExecutionMiddleware = async (ctx, next) => {
  await next();

  const { traceparent } =
    ctx.traceContext ??
    deriveTraceContext({
      traceparent: ctx.invocation.traceparent,
      runId: ctx.runId,
      runAttempt: ctx.runAttempt,
      stage: ctx.stage,
    });
  const usage =
    ctx.outcome?.usage ?? ctx.parsedStream?.usage ?? emptyAgentUsage();
  const status = ctx.runResult?.status ?? "pass";
  const stopReason =
    ctx.runResult?.stopReason ?? ctx.outcome?.stopReason ?? "completed";
  const genAiSystem =
    PROVIDER_GEN_AI_SYSTEM[
      ctx.provider as keyof typeof PROVIDER_GEN_AI_SYSTEM
    ] ?? ctx.provider;

  const attrs = buildAutomationSpanAttributes({
    capability: ctx.capability,
    stage: ctx.stage,
    harness: ctx.harness,
    provider: ctx.provider,
    workType: ctx.routing.workType,
    capabilityTier: ctx.routing.capabilityTier,
    routingEnforcement: ctx.routing.enforcement,
    stopReason,
    status,
    failureClass: ctx.runResult?.failureClass,
    credentialRef: ctx.invocation.credential.envVar,
    runId: ctx.runId,
    model: ctx.invocation.model,
    responseModel: ctx.outcome?.modelsUsed?.[0],
    genAiSystem,
    turnsUsed: ctx.outcome?.turnsUsed ?? 0,
    ...(ctx.invocation.maxTurns !== undefined
      ? { maxTurns: ctx.invocation.maxTurns }
      : {}),
    durationMs: ctx.durationMs ?? ctx.outcome?.durationMs ?? 0,
    ...(ctx.outcome?.costUsd !== undefined && ctx.outcome.costUsd !== null
      ? { costUsd: ctx.outcome.costUsd }
      : {}),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    reasoningTokens: usage.reasoningTokens,
    ...((ctx.runResult?.harnessProblems ?? ctx.outcome?.harnessProblems) !==
    undefined
      ? {
          harnessProblemsCount: (
            ctx.runResult?.harnessProblems ??
            ctx.outcome?.harnessProblems ??
            []
          ).length,
        }
      : {}),
  });

  const payload = buildOtlpSpanRecord({
    traceparent,
    spanName: `automation.stage.${ctx.stage}`,
    startTimeUnixNano: ctx.startTimeUnixNano ?? BigInt(Date.now()) * 1_000_000n,
    endTimeUnixNano: ctx.endTimeUnixNano ?? BigInt(Date.now()) * 1_000_000n,
    statusCode:
      status === "pass" || status === "skip" || status === "hold"
        ? "OK"
        : "ERROR",
    statusMessage: ctx.classifiedFailure?.summary,
    attributes: attrs,
  });

  const otelFile = writeIsolatedOutputFile(
    ctx.outputDir,
    path.join(ctx.outputDir, "otel.jsonl"),
    `${JSON.stringify(payload)}\n`,
    0o600,
  );
  ctx.otelPayload = payload;
  if (ctx.outcome !== undefined) {
    ctx.outcome = Object.freeze({ ...ctx.outcome, otelFile });
  }
  if (ctx.runResult !== undefined) {
    ctx.runResult = Object.freeze({
      ...ctx.runResult,
      artifacts: Object.freeze({
        ...ctx.runResult.artifacts,
        otelPath: otelFile,
      }),
    });
    writeIsolatedOutputFile(
      ctx.outputDir,
      path.join(ctx.outputDir, "run-result.v1.json"),
      JSON.stringify(ctx.runResult, null, 2),
      0o600,
    );
  }

  if (ctx.otlpEndpoint !== undefined && ctx.otlpEndpoint.trim() !== "") {
    try {
      await exportOtlpPayload({
        endpoint: ctx.otlpEndpoint,
        payload,
        allowInsecureLocalHttp: ctx.allowInsecureLocalHttp,
      });
    } catch (error) {
      ctx.extraProblems.push(
        `OTLP export warning: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
};
