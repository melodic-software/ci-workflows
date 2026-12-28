import { filtersSecurityDisclosures } from "#shared/presentation/index.ts";
import {
  buildAutomationSpanAttributes,
  buildOtlpSpanRecord,
  deriveTraceContext,
  exportOtlpPayload,
  sanitizeHarnessProblems,
} from "#shared/telemetry/index.ts";

import { scrubCredentials, writeOutputArtifact } from "../security.ts";
import { emptyAgentUsage } from "../stream-metadata.ts";
import { updateRunResult } from "./canonical-outcome-writer.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

function recordExportProblem(ctx: ExecutionContext, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const harnessProblems = Object.freeze([
    ...(ctx.outcome?.harnessProblems ?? []),
    scrubCredentials(`OTLP export warning: ${message}`, ctx.secretsToScrub),
  ]);
  if (ctx.outcome !== undefined) {
    ctx.outcome = Object.freeze({ ...ctx.outcome, harnessProblems });
  }
  updateRunResult(ctx, {
    harnessProblems: sanitizeHarnessProblems(harnessProblems),
  });
}

async function exportSpan(
  ctx: ExecutionContext,
  payload: ReturnType<typeof buildOtlpSpanRecord>,
): Promise<void> {
  if (ctx.otlpEndpoint !== undefined && ctx.otlpEndpoint.trim() !== "") {
    try {
      const { ok, status: httpStatus } = await exportOtlpPayload({
        endpoint: ctx.otlpEndpoint,
        payload,
        allowInsecureLocalHttp: ctx.allowInsecureLocalHttp,
      });
      if (!ok) throw new Error(`OTLP endpoint answered HTTP ${httpStatus}`);
    } catch (error) {
      recordExportProblem(ctx, error);
    }
  }
}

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
  const usage = ctx.outcome?.usage ?? ctx.parsedStream?.usage ?? emptyAgentUsage();
  const status = ctx.runResult?.status ?? "pass";
  const stopReason = ctx.runResult?.stopReason ?? ctx.outcome?.stopReason ?? "completed";

  const problems = ctx.runResult?.harnessProblems ?? ctx.outcome?.harnessProblems;
  const attrs = buildAutomationSpanAttributes({
    capability: ctx.capability,
    stage: ctx.stage,
    harness: ctx.harness,
    provider: ctx.provider,
    workType: ctx.routing.workType,
    modelLevel: ctx.routing.capabilityTier,
    routingEnforcement: ctx.routing.enforcement,
    stopReason,
    status,
    failureClass: ctx.runResult?.failureClass,
    credentialRef: ctx.invocation.credential.envVar,
    runId: ctx.runId,
    model: ctx.invocation.model,
    responseModel: ctx.outcome?.modelsUsed?.[0],
    turnsUsed: ctx.outcome?.turnsUsed ?? 0,
    maxTurns: ctx.invocation.maxTurns,
    durationMs: ctx.durationMs ?? ctx.outcome?.durationMs ?? 0,
    costUsd: ctx.outcome?.costUsd ?? undefined,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    reasoningTokens: usage.reasoningTokens,
    harnessProblems: filtersSecurityDisclosures(ctx.stage) ? undefined : problems,
    harnessProblemsCount: problems?.length,
  });

  const payload = buildOtlpSpanRecord({
    traceparent,
    spanName: `automation.stage.${ctx.stage}`,
    startTimeUnixNano: ctx.startTimeUnixNano ?? BigInt(Date.now()) * 1_000_000n,
    endTimeUnixNano: ctx.endTimeUnixNano ?? BigInt(Date.now()) * 1_000_000n,
    statusCode: status === "pass" || status === "skip" || status === "hold" ? "OK" : "ERROR",
    statusMessage: ctx.classifiedFailure?.summary,
    attributes: attrs,
  });

  const otelFile = writeOutputArtifact(ctx.outputDir, "otel.jsonl", `${JSON.stringify(payload)}\n`);
  ctx.otelPayload = payload;
  if (ctx.outcome !== undefined) {
    ctx.outcome = Object.freeze({ ...ctx.outcome, otelFile });
  }
  updateRunResult(ctx, { artifacts: { otelPath: otelFile } });

  await exportSpan(ctx, payload);
};
