import {
  type AgentExecutionArtifacts,
  type AgentExecutionCost,
  type AgentExecutionPartition,
  type AgentExecutionResult,
  type AgentExecutionRouting,
  type AgentOutcome,
  type AgentUsage,
  type AuthMode,
  type ChangeRef,
  type CostSource,
  type DeliveryMetrics,
  type FailureClass,
  type HarnessId,
  isJudgedStageId,
  type JudgeProvenance,
  omitUndefined,
  type ProviderId,
  type RecoveryMetrics,
  type RemediationKind,
  type ReworkMetrics,
  SoundnessViolationError,
  type StopReason,
  type WorkItemRef,
} from "#shared/kernel/index.ts";

import { sanitizeHarnessProblems } from "./harness-problems.ts";
import { deriveTraceContext, toNonNegativeInt } from "./otel-telemetry.ts";

export interface BuildRunResultInput {
  readonly runId: string;
  readonly runAttempt?: number | undefined;
  readonly traceparent?: string | undefined;
  readonly capability?: string | undefined;
  readonly stage: string;
  readonly partition?: AgentExecutionPartition | undefined;
  readonly status: AgentExecutionResult["status"];
  readonly failureClass?: FailureClass | undefined;
  readonly harness: HarnessId;
  readonly provider: ProviderId | string;
  readonly model: string;
  readonly authMode: AuthMode;
  readonly routing: AgentExecutionRouting;
  readonly outcome: AgentOutcome;
  readonly maxTurns?: number | undefined;
  readonly explicitCostSource?: CostSource | undefined;
  readonly remediationKind?: RemediationKind | undefined;
  readonly judgeProvenance?: JudgeProvenance | undefined;
  readonly workItemRef?: WorkItemRef | undefined;
  readonly changeRef?: ChangeRef | undefined;
  readonly delivery?: DeliveryMetrics | undefined;
  readonly recovery?: RecoveryMetrics | undefined;
  readonly rework?: ReworkMetrics | undefined;
  readonly artifacts?: AgentExecutionArtifacts | undefined;
  readonly recordedAt?: string | undefined;
}

export function resolveCostAttribution(params: {
  readonly costUsd: number | null | undefined;
  readonly authMode: AuthMode;
  readonly explicitSource?: CostSource | undefined;
}): AgentExecutionCost {
  if (params.explicitSource !== undefined) {
    return Object.freeze({
      amountUsd: params.costUsd ?? null,
      source: params.explicitSource,
    });
  }
  if (params.authMode === "oauth-secret" || params.authMode === "local-session") {
    return Object.freeze({
      amountUsd: params.costUsd ?? null,
      source: "subscription-included",
    });
  }
  if (typeof params.costUsd === "number" && Number.isFinite(params.costUsd)) {
    return Object.freeze({
      amountUsd: params.costUsd,
      source: "cli-reported",
    });
  }
  return Object.freeze({
    amountUsd: null,
    source: "unknown",
  });
}

function normalizeUsage(usage: AgentUsage): AgentUsage {
  return Object.freeze({
    inputTokens: toNonNegativeInt(usage.inputTokens),
    outputTokens: toNonNegativeInt(usage.outputTokens),
    cacheReadTokens: toNonNegativeInt(usage.cacheReadTokens),
    cacheWriteTokens: toNonNegativeInt(usage.cacheWriteTokens),
    reasoningTokens: toNonNegativeInt(usage.reasoningTokens),
    contextWindowTokens:
      usage.contextWindowTokens === null ? null : toNonNegativeInt(usage.contextWindowTokens),
  });
}

function resolveStopReason(input: BuildRunResultInput): StopReason {
  if (input.outcome.stopReason !== undefined) {
    return input.outcome.stopReason;
  }
  if (input.status === "pass" || input.status === "skip" || input.status === "hold") {
    return "completed";
  }
  if (input.status === "cancelled") {
    return "cancelled";
  }
  return "unknown-error";
}

function assertJudgedStageProvenance(input: BuildRunResultInput): void {
  if (
    isJudgedStageId(input.stage) &&
    input.status !== "skip" &&
    input.judgeProvenance === undefined
  ) {
    throw new SoundnessViolationError(
      "JUDGED_STAGE_MISSING_PROVENANCE",
      `judged stage "${input.stage}" with status "${input.status}" requires judgeProvenance`,
    );
  }
}

function collectArtifacts(outcome: AgentOutcome): AgentExecutionArtifacts {
  return omitUndefined({
    structuredOutputPath: outcome.structuredOutputPath,
    transcriptPath: outcome.transcriptPath,
    sealedTranscriptPath: outcome.sealedTranscriptPath,
    otelPath: outcome.otelFile,
    sealedOtelPath: outcome.sealedOtelPath,
    patchPath: outcome.patchPath,
  });
}

export function buildRunResult(input: BuildRunResultInput): AgentExecutionResult {
  assertJudgedStageProvenance(input);
  const { outcome } = input;
  const trace = deriveTraceContext({
    traceparent: input.traceparent,
    runId: input.runId,
    runAttempt: input.runAttempt,
    stage: input.stage,
  });
  return Object.freeze(
    omitUndefined({
      schemaVersion: 1 as const,
      runId: input.runId,
      runAttempt: input.runAttempt,
      traceId: trace.traceId,
      spanId: trace.spanId,
      traceparent: trace.traceparent,
      capability: input.capability,
      stage: input.stage,
      partition: input.partition,
      status: input.status,
      failureClass: input.failureClass,
      harness: input.harness,
      provider: input.provider,
      model: input.model,
      modelsUsed: outcome.modelsUsed,
      routing: input.routing,
      stopReason: resolveStopReason(input),
      usage: normalizeUsage(outcome.usage),
      cost: resolveCostAttribution({
        costUsd: outcome.costUsd,
        authMode: input.authMode,
        explicitSource: input.explicitCostSource,
      }),
      durationMs: toNonNegativeInt(outcome.durationMs ?? 0),
      turnsUsed: toNonNegativeInt(outcome.turnsUsed),
      maxTurns: input.maxTurns,
      resetsAt: outcome.resetsAt,
      handoff: outcome.handoffReason === undefined ? undefined : true,
      handoffReason: outcome.handoffReason,
      harnessProblems: sanitizeHarnessProblems(outcome.harnessProblems),
      discloseLimits: outcome.discloseLimits,
      remediationKind: input.remediationKind,
      judgeProvenance: input.judgeProvenance,
      workItemRef: input.workItemRef,
      changeRef: input.changeRef,
      delivery: input.delivery,
      recovery: input.recovery,
      rework: input.rework,
      artifacts: Object.freeze(input.artifacts ?? collectArtifacts(outcome)),
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    }),
  );
}
