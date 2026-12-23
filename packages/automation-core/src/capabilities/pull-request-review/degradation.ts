/**
 * Pure Tier-3 graceful degradation policy ("pre-AI deterministic-only mode") for
 * same-repo PRs when automation is OFF, stage review is disabled, or all AI providers
 * (including Codex App fallback) are disabled or quota-exhausted.
 * Fork PRs (`!isSameRepo`), real AI findings, and Codex `has_unresolved_findings`
 * ALWAYS remain strictly fail-closed.
 * Zero Node builtins, zero I/O.
 */

import {
  CODEX_ELIGIBLE_FAILURE_CLASSES,
  type CodexFallbackStageDecision,
  codexReviewFoundNothing,
  evaluateCodexFallbackForStage,
  legFailureToken,
} from "./codex-fallback.ts";
import { describeCodexRejection } from "./codex-rejection.ts";
import type {
  CodexFallbackInput,
  DegradationContextInput,
  StageLegOutcomeInput,
} from "./verdict-types.ts";

export const AUTOMATION_OFF_DETERMINISTIC_PROVENANCE =
  "automation-off-deterministic";
export const DEGRADED_DETERMINISTIC_PROVENANCE = "degraded-deterministic";

/** How a review stage ended once Codex and the degradation rules were applied. */
export interface ResolvedReviewStage {
  readonly verdict: string;
  readonly provenance: string;
  /** The review stopped at a limit, and Codex didn't report this commit free of findings. */
  readonly stoppedAtLimit?: boolean | undefined;
}

export interface StageDegradationDecision {
  readonly degraded: boolean;
  readonly provenance: string;
  readonly reason: string;
}

export interface ResolveStageDegradationParams {
  readonly lane: "code-review" | "security-review" | "spec-verify";
  readonly isSameRepo: boolean;
  readonly automationDisabled: boolean;
  readonly stageReviewDisabled: boolean;
  readonly providerDisabled: boolean;
  readonly quotaExhausted: boolean;
  readonly codexHasUnresolvedFindings: boolean;
  readonly hasNonMissingFailure: boolean;
}

/**
 * Return true when at least one leg executed and every failed/handoff leg failed
 * strictly due to `rate-limit` or `credit-stop`.
 */
export function isQuotaOnlyLegFailure(
  legOutcomes: readonly StageLegOutcomeInput[] | undefined,
): boolean {
  if (!Array.isArray(legOutcomes) || legOutcomes.length === 0) return false;
  const executed = legOutcomes.filter(
    (leg) =>
      leg &&
      leg.result !== "skipped" &&
      (leg.result === "failure" ||
        Boolean(leg.handoff) ||
        legFailureToken(leg) !== ""),
  );
  if (executed.length === 0) return false;
  return executed.every((leg) =>
    CODEX_ELIGIBLE_FAILURE_CLASSES.has(legFailureToken(leg)),
  );
}

export function hasNonQuotaLegFailure(
  legOutcomes: readonly StageLegOutcomeInput[] | undefined,
): boolean {
  if (!Array.isArray(legOutcomes)) return false;
  return legOutcomes.some(
    (leg) =>
      leg &&
      leg.result === "failure" &&
      !CODEX_ELIGIBLE_FAILURE_CLASSES.has(legFailureToken(leg)),
  );
}

/**
 * Determine whether an unavailable AI stage may gracefully degrade to Tier-3
 * deterministic-only mode.
 */
export function resolveStageDegradation(
  params: ResolveStageDegradationParams,
): StageDegradationDecision {
  const {
    lane,
    isSameRepo,
    automationDisabled,
    stageReviewDisabled,
    providerDisabled,
    quotaExhausted,
    codexHasUnresolvedFindings,
    hasNonMissingFailure,
  } = params;

  if (!isSameRepo || hasNonMissingFailure || codexHasUnresolvedFindings) {
    return Object.freeze({ degraded: false, provenance: "", reason: "" });
  }

  if (automationDisabled) {
    return Object.freeze({
      degraded: true,
      provenance: AUTOMATION_OFF_DETERMINISTIC_PROVENANCE,
      reason: `${lane} skipped (automation OFF; pre-AI deterministic-only mode)`,
    });
  }

  if (stageReviewDisabled) {
    return Object.freeze({
      degraded: true,
      provenance: AUTOMATION_OFF_DETERMINISTIC_PROVENANCE,
      reason: `${lane} skipped (stage review disabled via workflow variable)`,
    });
  }

  if (providerDisabled) {
    return Object.freeze({
      degraded: true,
      provenance: DEGRADED_DETERMINISTIC_PROVENANCE,
      reason: `${lane} skipped (configured provider disabled and fallback unavailable)`,
    });
  }

  if (quotaExhausted) {
    return Object.freeze({
      degraded: true,
      provenance: DEGRADED_DETERMINISTIC_PROVENANCE,
      reason: `${lane} skipped (AI providers rate-limited/credit-stopped and fallback unavailable)`,
    });
  }

  return Object.freeze({ degraded: false, provenance: "", reason: "" });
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
          partitionFailureClasses:
            codexFallback?.securityPartitionFailureClasses,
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
  readonly laneResult: {
    readonly verdict: string;
    readonly missingPartitionIds: readonly string[];
    readonly hasNonMissingFailure: boolean;
  };
  readonly laneFailureReasons: readonly string[];
  readonly failureReasons: string[];
  readonly degradedReasons?: string[] | undefined;
  readonly codexFallback?: CodexFallbackInput | undefined;
  readonly degradation?: DegradationContextInput | undefined;
  readonly isSameRepo: boolean;
  readonly laneInputs: ReturnType<typeof resolveLaneInputs>;
}

function evaluateFallbackTier3Degradation(
  params: FallbackHierarchyParams,
  decision: CodexFallbackStageDecision,
): ResolvedReviewStage {
  const { laneInputs } = params;
  const quotaExhausted = decision.eligible && !laneInputs.disabledByFlag;
  const tier3 = resolveStageDegradation({
    lane: params.lane,
    isSameRepo: Boolean(params.degradation?.isSameRepo ?? params.isSameRepo),
    automationDisabled: laneInputs.automationDisabled,
    stageReviewDisabled: laneInputs.stageReviewDisabled,
    providerDisabled: laneInputs.providerDisabled,
    quotaExhausted,
    codexHasUnresolvedFindings: decision.hasUnresolvedFindings,
    hasNonMissingFailure: !decision.eligible,
  });
  if (tier3.degraded) {
    params.degradedReasons?.push(
      [tier3.reason, describeCodexRejection(decision)]
        .filter(Boolean)
        .join("; "),
    );
    return {
      verdict: "skip",
      provenance: tier3.provenance,
      stoppedAtLimit: quotaExhausted,
    };
  }
  params.failureReasons.push(...params.laneFailureReasons);
  if (decision.eligible && decision.reason) {
    params.failureReasons.push(decision.reason);
  }
  return { verdict: params.laneResult.verdict, provenance: "" };
}

function applyFallbackHierarchy(
  params: FallbackHierarchyParams,
): ResolvedReviewStage {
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
  if (decision.satisfied) {
    return {
      verdict: "pass",
      provenance: decision.provenance,
      stoppedAtLimit:
        !laneInputs.disabledByFlag &&
        (!codexReviewFoundNothing(params.lane, params.codexFallback) ||
          params.codexFallback?.securityFindingOnHead),
    };
  }
  return evaluateFallbackTier3Degradation(params, decision);
}

/**
 * Reconcile a reduced review lane through Tier-2 Codex fallback and Tier-3
 * deterministic-only degradation (strictly same-repo and never over findings).
 */
export function resolveStageWithCodexFallback(params: {
  readonly lane: "code-review" | "security-review";
  readonly headSha: string;
  readonly totalPartitionCount: number;
  readonly laneResult: {
    readonly verdict: string;
    readonly missingPartitionIds: readonly string[];
    readonly hasNonMissingFailure: boolean;
  };
  readonly laneFailureReasons: readonly string[];
  readonly failureReasons: string[];
  readonly degradedReasons?: string[] | undefined;
  readonly codexFallback?: CodexFallbackInput | undefined;
  readonly degradation?: DegradationContextInput | undefined;
  readonly isSameRepo?: boolean | undefined;
}): ResolvedReviewStage {
  const laneInputs = resolveLaneInputs(
    params.lane,
    params.codexFallback,
    params.degradation,
  );
  const emptyFastPath =
    laneInputs.disabledByFlag &&
    params.totalPartitionCount === 0 &&
    params.laneResult.verdict === "fail";
  const onlyMissing =
    !params.laneResult.hasNonMissingFailure &&
    params.laneResult.missingPartitionIds.length > 0;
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
