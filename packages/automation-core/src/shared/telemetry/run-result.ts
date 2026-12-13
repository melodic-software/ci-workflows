/**
 * Canonical `run-result.v1.json` (`AgentExecutionResult`) builder matching
 * `schemas/v1/agent-execution-result.schema.json`, preserving `#1454` + `#1456`
 * `harnessProblems` and `discloseLimits` semantics, judged-stage provenance guards,
 * subscription cost-source attribution, and optional DORA+Rework metrics.
 */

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
  type ProviderId,
  type RecoveryMetrics,
  type RemediationKind,
  type ReworkMetrics,
  SoundnessViolationError,
  type StopReason,
  type WorkItemRef,
} from "#shared/kernel/index.ts";
import { deriveTraceContext } from "./otel-telemetry.ts";

const MAX_HARNESS_PROBLEMS = 10;
const MAX_HARNESS_PROBLEM_LEN = 300;

function stripControlCharacters(text: string): string {
  let out = "";
  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx);
    const isControl = (code >= 0 && code <= 31) || code === 127;
    out += isControl ? " " : (text[idx] ?? "");
  }
  return out;
}

export interface BuildRunResultInput {
  readonly runId: string;
  readonly runAttempt?: number | undefined;
  readonly traceparent?: string | undefined;
  readonly capability?: string | undefined;
  readonly stage: string;
  readonly partition?: AgentExecutionPartition | undefined;
  readonly status: "pass" | "fail" | "skip" | "hold" | "error" | "cancelled";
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

/** Normalizes and bounds `#1456` `harnessProblems` lines for schema-safe persistence. */
export function sanitizeHarnessProblems(
  problems: readonly string[] | undefined,
): readonly string[] | undefined {
  if (problems === undefined || problems.length === 0) {
    return undefined;
  }
  const sanitized: string[] = [];
  for (const raw of problems) {
    const cleaned = stripControlCharacters(raw).trim();
    if (cleaned !== "") {
      sanitized.push(cleaned.slice(0, MAX_HARNESS_PROBLEM_LEN));
    }
    if (sanitized.length >= MAX_HARNESS_PROBLEMS) {
      break;
    }
  }
  return sanitized.length > 0 ? Object.freeze(sanitized) : undefined;
}

/** Determines canonical `cost.source` without fabricating dollar spend for OAuth/local sessions. */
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
  if (
    params.authMode === "oauth-secret" ||
    params.authMode === "local-session"
  ) {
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
    inputTokens: Math.max(0, Math.trunc(usage.inputTokens)),
    outputTokens: Math.max(0, Math.trunc(usage.outputTokens)),
    cacheReadTokens: Math.max(0, Math.trunc(usage.cacheReadTokens)),
    cacheWriteTokens: Math.max(0, Math.trunc(usage.cacheWriteTokens)),
    reasoningTokens: Math.max(0, Math.trunc(usage.reasoningTokens)),
    contextWindowTokens:
      usage.contextWindowTokens === null
        ? null
        : Math.max(0, Math.trunc(usage.contextWindowTokens)),
  });
}

function resolveStopReason(input: BuildRunResultInput): StopReason {
  if (input.outcome.stopReason !== undefined) {
    return input.outcome.stopReason;
  }
  if (
    input.status === "pass" ||
    input.status === "skip" ||
    input.status === "hold"
  ) {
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

/** Builds a schema-valid `AgentExecutionResult` (`run-result.v1.json`) record. */
export function buildRunResult(
  input: BuildRunResultInput,
): AgentExecutionResult {
  assertJudgedStageProvenance(input);
  const trace = deriveTraceContext({
    traceparent: input.traceparent,
    runId: input.runId,
    runAttempt: input.runAttempt,
    stage: input.stage,
  });
  const cost = resolveCostAttribution({
    costUsd: input.outcome.costUsd,
    authMode: input.authMode,
    explicitSource: input.explicitCostSource,
  });
  const harnessProblems = sanitizeHarnessProblems(
    input.outcome.harnessProblems,
  );
  const artifacts = input.artifacts ?? {
    ...(input.outcome.structuredOutputPath !== undefined
      ? { structuredOutputPath: input.outcome.structuredOutputPath }
      : {}),
    transcriptPath: input.outcome.transcriptPath,
    ...(input.outcome.sealedTranscriptPath !== undefined
      ? { sealedTranscriptPath: input.outcome.sealedTranscriptPath }
      : {}),
    ...(input.outcome.otelFile !== undefined
      ? { otelPath: input.outcome.otelFile }
      : {}),
    ...(input.outcome.sealedOtelPath !== undefined
      ? { sealedOtelPath: input.outcome.sealedOtelPath }
      : {}),
    ...(input.outcome.patchPath !== undefined
      ? { patchPath: input.outcome.patchPath }
      : {}),
  };

  return Object.freeze({
    schemaVersion: 1 as const,
    runId: input.runId,
    ...(input.runAttempt !== undefined ? { runAttempt: input.runAttempt } : {}),
    traceId: trace.traceId,
    spanId: trace.spanId,
    traceparent: trace.traceparent,
    ...(input.capability !== undefined ? { capability: input.capability } : {}),
    stage: input.stage,
    ...(input.partition !== undefined ? { partition: input.partition } : {}),
    status: input.status,
    ...(input.failureClass !== undefined
      ? { failureClass: input.failureClass }
      : {}),
    harness: input.harness,
    provider: input.provider,
    model: input.model,
    ...(input.outcome.modelsUsed !== undefined
      ? { modelsUsed: input.outcome.modelsUsed }
      : {}),
    routing: input.routing,
    stopReason: resolveStopReason(input),
    usage: normalizeUsage(input.outcome.usage),
    cost,
    durationMs: Math.max(0, Math.trunc(input.outcome.durationMs ?? 0)),
    turnsUsed: Math.max(0, Math.trunc(input.outcome.turnsUsed)),
    ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
    ...(input.outcome.resetsAt !== undefined
      ? { resetsAt: input.outcome.resetsAt }
      : {}),
    ...(input.outcome.handoffReason !== undefined
      ? { handoff: true, handoffReason: input.outcome.handoffReason }
      : {}),
    ...(harnessProblems !== undefined ? { harnessProblems } : {}),
    ...(input.outcome.discloseLimits !== undefined
      ? { discloseLimits: input.outcome.discloseLimits }
      : {}),
    ...(input.remediationKind !== undefined
      ? { remediationKind: input.remediationKind }
      : {}),
    ...(input.judgeProvenance !== undefined
      ? { judgeProvenance: input.judgeProvenance }
      : {}),
    ...(input.workItemRef !== undefined
      ? { workItemRef: input.workItemRef }
      : {}),
    ...(input.changeRef !== undefined ? { changeRef: input.changeRef } : {}),
    ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
    ...(input.recovery !== undefined ? { recovery: input.recovery } : {}),
    ...(input.rework !== undefined ? { rework: input.rework } : {}),
    artifacts: Object.freeze(artifacts),
    recordedAt: input.recordedAt ?? new Date().toISOString(),
  });
}
