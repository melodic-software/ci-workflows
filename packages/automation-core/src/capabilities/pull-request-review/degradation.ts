import {
  earliestReset,
  failureClassOf,
  hasFailed,
  LIMIT_FAILURE_CLASSES,
  type LimitRefusal,
} from "#shared/kernel/index.ts";

import {
  type CodexFallbackStageDecision,
  codexReviewFoundNothing,
  evaluateCodexFallbackForStage,
} from "./codex-fallback.ts";
import { describeCodexRejection } from "./codex-rejection.ts";
import type { ReducePartitionLaneResult } from "./partition-verdict.ts";
import { WAITING_VERDICT } from "./review-wait.ts";
import type {
  CodexFallbackInput,
  DegradationContextInput,
  StageLegOutcomeInput,
} from "./verdict-types.ts";

export const AUTOMATION_OFF_DETERMINISTIC_PROVENANCE = "automation-off-deterministic";
export const DEGRADED_DETERMINISTIC_PROVENANCE = "degraded-deterministic";

export interface ResolvedReviewStage {
  readonly verdict: string;
  readonly provenance: string;
  readonly refusal?: LimitRefusal | undefined;
  readonly refusalCoveredByCodex?: LimitRefusal | undefined;
  readonly switchedOff?: boolean | undefined;
}

export function waitingStage(refusal: LimitRefusal): ResolvedReviewStage {
  return { verdict: WAITING_VERDICT, provenance: DEGRADED_DETERMINISTIC_PROVENANCE, refusal };
}

export interface StageDegradationDecision {
  readonly verdict: "" | "skip" | typeof WAITING_VERDICT;
  readonly provenance: string;
  readonly reason: string;
}

export interface ResolveStageDegradationParams {
  readonly lane: "code-review" | "security-review" | "spec-verify";
  readonly isSameRepo: boolean;
  readonly automationDisabled: boolean;
  readonly stageReviewDisabled: boolean;
  readonly providerDisabled: boolean;
  readonly refusal: LimitRefusal | undefined;
  readonly codexHasUnresolvedFindings: boolean;
  readonly hasNonMissingFailure: boolean;
}

export function hasNonQuotaLegFailure(
  legOutcomes: readonly StageLegOutcomeInput[] | undefined,
): boolean {
  if (!Array.isArray(legOutcomes)) return false;
  return legOutcomes.some(
    (leg) => leg && hasFailed(leg) && !LIMIT_FAILURE_CLASSES.has(failureClassOf(leg)),
  );
}

export function resolveStageDegradation(
  params: ResolveStageDegradationParams,
): StageDegradationDecision {
  const {
    lane,
    isSameRepo,
    automationDisabled,
    stageReviewDisabled,
    providerDisabled,
    refusal,
    codexHasUnresolvedFindings,
    hasNonMissingFailure,
  } = params;

  if (!isSameRepo || hasNonMissingFailure || codexHasUnresolvedFindings) {
    return Object.freeze({ verdict: "", provenance: "", reason: "" });
  }

  if (automationDisabled) {
    return Object.freeze({
      verdict: "skip",
      provenance: AUTOMATION_OFF_DETERMINISTIC_PROVENANCE,
      reason: `${lane} skipped (automation OFF; pre-AI deterministic-only mode)`,
    });
  }

  if (stageReviewDisabled) {
    return Object.freeze({
      verdict: "skip",
      provenance: AUTOMATION_OFF_DETERMINISTIC_PROVENANCE,
      reason: `${lane} skipped (stage review disabled via workflow variable)`,
    });
  }

  if (providerDisabled) {
    return Object.freeze({
      verdict: "skip",
      provenance: DEGRADED_DETERMINISTIC_PROVENANCE,
      reason: `${lane} skipped (configured provider disabled and fallback unavailable)`,
    });
  }

  if (refusal) {
    const until = refusal.resetsAt === null ? "" : `; limit resets at ${refusal.resetsAt}`;
    return Object.freeze({
      verdict: WAITING_VERDICT,
      provenance: DEGRADED_DETERMINISTIC_PROVENANCE,
      reason: `${lane} waits (AI providers rate-limited/credit-stopped and fallback unavailable${until})`,
    });
  }

  return Object.freeze({ verdict: "", provenance: "", reason: "" });
}

function resolveLaneInputs(
  lane: "code-review" | "security-review",
  codexFallback?: CodexFallbackInput,
  degradation?: DegradationContextInput,
) {
  const laneInputs =
    lane === "code-review"
      ? {
          stageReviewDisabled: Boolean(degradation?.codeReviewDisabled),
          providerDisabled: Boolean(degradation?.codeProviderDisabled),
          claudeDisabled: Boolean(codexFallback?.codeClaudeDisabled),
          legOutcomes: codexFallback?.codeLegOutcomes,
          partitionFailureClasses: codexFallback?.codePartitionFailureClasses,
        }
      : {
          stageReviewDisabled: Boolean(degradation?.securityReviewDisabled),
          providerDisabled: Boolean(degradation?.securityProviderDisabled),
          claudeDisabled: Boolean(codexFallback?.securityClaudeDisabled),
          legOutcomes: codexFallback?.securityLegOutcomes,
          partitionFailureClasses: codexFallback?.securityPartitionFailureClasses,
        };
  const automationDisabled = Boolean(degradation?.automationDisabled);
  return {
    ...laneInputs,
    automationDisabled,
    disabledByFlag:
      laneInputs.claudeDisabled ||
      automationDisabled ||
      laneInputs.stageReviewDisabled ||
      laneInputs.providerDisabled,
  };
}

interface FallbackHierarchyParams {
  readonly lane: "code-review" | "security-review";
  readonly headSha: string;
  readonly totalPartitionCount: number;
  readonly emptyFastPath: boolean;
  readonly laneResult: ReducePartitionLaneResult;
  readonly laneFailureReasons: readonly string[];
  readonly failureReasons: string[];
  readonly degradedReasons?: string[] | undefined;
  readonly codexFallback?: CodexFallbackInput | undefined;
  readonly degradation?: DegradationContextInput | undefined;
  readonly isSameRepo: boolean;
  readonly laneInputs: ReturnType<typeof resolveLaneInputs>;
}

const ESCALATE = "escalate";

function evaluateFallbackTier3Degradation(
  params: FallbackHierarchyParams,
  decision: CodexFallbackStageDecision,
  refusal: LimitRefusal | undefined,
): ResolvedReviewStage {
  const { laneInputs } = params;
  const tier3 = resolveStageDegradation({
    lane: params.lane,
    isSameRepo: Boolean(params.degradation?.isSameRepo ?? params.isSameRepo),
    automationDisabled: laneInputs.automationDisabled,
    stageReviewDisabled: laneInputs.stageReviewDisabled,
    providerDisabled: laneInputs.providerDisabled,
    refusal,
    codexHasUnresolvedFindings: decision.hasUnresolvedFindings,
    hasNonMissingFailure: !decision.eligible,
  });
  if (tier3.verdict) {
    params.degradedReasons?.push(
      [tier3.reason, describeCodexRejection(decision)].filter(Boolean).join("; "),
    );
    const isEscalated = params.laneResult.reportedVerdict === ESCALATE;
    return {
      verdict: isEscalated ? ESCALATE : tier3.verdict,
      provenance: isEscalated ? "" : tier3.provenance,
      refusal,
      switchedOff: refusal === undefined,
    };
  }
  params.failureReasons.push(...params.laneFailureReasons);
  if (decision.eligible && decision.reason) {
    params.failureReasons.push(decision.reason);
  }
  return { verdict: params.laneResult.verdict, provenance: "" };
}

function applyFallbackHierarchy(params: FallbackHierarchyParams): ResolvedReviewStage {
  const { laneInputs } = params;
  const decision = evaluateCodexFallbackForStage({
    lane: params.lane,
    headSha: params.headSha,
    comments: params.codexFallback?.comments ?? [],
    expectedBotUserId: params.codexFallback?.expectedBotUserId,
    expectedBotLogin: params.codexFallback?.expectedBotLogin,
    baseChangedAt: params.codexFallback?.baseChangedAt,
    claudeDisabledByFlag: laneInputs.disabledByFlag,
    legOutcomes: laneInputs.legOutcomes,
    missingPartitionIds: params.emptyFastPath
      ? ["pre-ai-fast-path"]
      : params.laneResult.missingPartitionIds,
    partitionFailureClasses: laneInputs.partitionFailureClasses,
    totalPartitionCount: params.emptyFastPath ? 1 : params.totalPartitionCount,
  });
  const refusal =
    decision.eligible && !laneInputs.disabledByFlag
      ? { resetsAt: earliestReset(laneInputs.legOutcomes) }
      : undefined;
  if (decision.satisfied) {
    const isClean =
      codexReviewFoundNothing(params.lane, params.codexFallback) &&
      !params.codexFallback?.securityFindingOnHead;
    const isEscalated = params.laneResult.reportedVerdict === ESCALATE;
    return {
      verdict: isEscalated ? ESCALATE : "pass",
      provenance: isEscalated ? "" : decision.provenance,
      ...(isClean ? {} : { refusalCoveredByCodex: refusal, switchedOff: refusal === undefined }),
    };
  }
  return evaluateFallbackTier3Degradation(params, decision, refusal);
}

export function resolveStageWithCodexFallback(params: {
  readonly lane: "code-review" | "security-review";
  readonly headSha: string;
  readonly totalPartitionCount: number;
  readonly laneResult: ReducePartitionLaneResult;
  readonly laneFailureReasons: readonly string[];
  readonly failureReasons: string[];
  readonly degradedReasons?: string[] | undefined;
  readonly codexFallback?: CodexFallbackInput | undefined;
  readonly degradation?: DegradationContextInput | undefined;
  readonly isSameRepo?: boolean | undefined;
}): ResolvedReviewStage {
  const laneInputs = resolveLaneInputs(params.lane, params.codexFallback, params.degradation);
  const emptyFastPath =
    laneInputs.disabledByFlag &&
    params.totalPartitionCount === 0 &&
    params.laneResult.verdict === "fail";
  const { hasNonMissingFailure, missingPartitionIds, reportedVerdict } = params.laneResult;
  const canWait =
    !hasNonMissingFailure || (reportedVerdict === ESCALATE && !laneInputs.disabledByFlag);
  const onlyMissing = canWait && missingPartitionIds.length > 0;
  const canAttempt =
    Boolean(params.codexFallback || laneInputs.disabledByFlag) &&
    params.laneResult.verdict === "fail" &&
    (onlyMissing || emptyFastPath);

  if (!canAttempt) {
    params.failureReasons.push(...params.laneFailureReasons);
    return { verdict: params.laneResult.verdict, provenance: "" };
  }
  return applyFallbackHierarchy({
    ...params,
    emptyFastPath,
    isSameRepo: params.isSameRepo ?? false,
    laneInputs,
  });
}
