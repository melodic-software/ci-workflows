/**
 * Pure Tier-3 graceful degradation policy ("pre-AI deterministic-only mode") for
 * same-repo PRs when automation is OFF, stage review is disabled, or all AI providers
 * (including Codex App fallback) are disabled or quota-exhausted.
 * Fork PRs (`!isSameRepo`), real AI findings, and Codex `has_unresolved_findings`
 * ALWAYS remain strictly fail-closed.
 * Zero Node builtins, zero I/O.
 */

import {
  codexReviewFoundNothing,
  evaluateCodexFallbackForStage,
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

const QUOTA_FAILURE_CLASSES = new Set(["rate-limit", "credit-stop"]);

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
        String(leg.failureClass || leg.laneClass || "").trim() !== ""),
  );
  if (executed.length === 0) return false;
  return executed.every((leg) =>
    QUOTA_FAILURE_CLASSES.has(
      String(leg.failureClass || leg.laneClass || "").trim(),
    ),
  );
}

export function hasNonQuotaLegFailure(
  legOutcomes: readonly StageLegOutcomeInput[] | undefined,
): boolean {
  if (!Array.isArray(legOutcomes) || legOutcomes.length === 0) return false;
  return legOutcomes.some(
    (leg) =>
      leg &&
      leg.result === "failure" &&
      !QUOTA_FAILURE_CLASSES.has(
        String(leg.failureClass || leg.laneClass || "").trim(),
      ),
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

function resolveDisabledFlags(
  lane: "code-review" | "security-review",
  codexFallback?: CodexFallbackInput,
  degradation?: DegradationContextInput,
) {
  const isCode = lane === "code-review";
  const automationDisabled = Boolean(degradation?.automationDisabled);
  const stageReviewDisabled = Boolean(
    isCode
      ? degradation?.codeReviewDisabled
      : degradation?.securityReviewDisabled,
  );
  const providerDisabled = Boolean(
    isCode
      ? degradation?.codeProviderDisabled
      : degradation?.securityProviderDisabled,
  );
  const claudeFlag = Boolean(
    isCode
      ? codexFallback?.codeClaudeDisabled
      : codexFallback?.securityClaudeDisabled,
  );
  return {
    isCode,
    automationDisabled,
    stageReviewDisabled,
    providerDisabled,
    disabledByFlag:
      claudeFlag ||
      automationDisabled ||
      stageReviewDisabled ||
      providerDisabled,
  };
}

function evaluateFallbackTier3Degradation(params: {
  readonly lane: "code-review" | "security-review";
  readonly decisionEligible: boolean;
  readonly decisionHasUnresolvedFindings: boolean;
  readonly decisionReason: string;
  readonly codexRejection: string;
  readonly emptyFastPath: boolean;
  readonly hasNonMissingFailure: boolean;
  readonly isSameRepo: boolean;
  readonly flags: ReturnType<typeof resolveDisabledFlags>;
  readonly laneResultVerdict: string;
  readonly laneFailureReasons: readonly string[];
  readonly failureReasons: string[];
  readonly degradedReasons?: string[] | undefined;
}): ResolvedReviewStage {
  const hardFailure =
    (!params.emptyFastPath && params.hasNonMissingFailure) ||
    !params.decisionEligible;
  const quotaExhausted =
    params.decisionEligible && !params.flags.disabledByFlag;
  const tier3 = resolveStageDegradation({
    lane: params.lane,
    isSameRepo: params.isSameRepo,
    automationDisabled: params.flags.automationDisabled,
    stageReviewDisabled: params.flags.stageReviewDisabled,
    providerDisabled: params.flags.providerDisabled,
    quotaExhausted,
    codexHasUnresolvedFindings: params.decisionHasUnresolvedFindings,
    hasNonMissingFailure: hardFailure,
  });
  if (tier3.degraded) {
    if (params.degradedReasons && tier3.reason) {
      params.degradedReasons.push(
        [tier3.reason, params.codexRejection].filter(Boolean).join("; "),
      );
    }
    return {
      verdict: "skip",
      provenance: tier3.provenance,
      stoppedAtLimit: quotaExhausted,
    };
  }
  params.failureReasons.push(...params.laneFailureReasons);
  if (params.decisionEligible && params.decisionReason) {
    params.failureReasons.push(params.decisionReason);
  }
  return { verdict: params.laneResultVerdict, provenance: "" };
}

function applyFallbackHierarchy(params: {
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
  readonly flags: ReturnType<typeof resolveDisabledFlags>;
}): ResolvedReviewStage {
  const { flags } = params;
  const decision = evaluateCodexFallbackForStage({
    lane: params.lane,
    headSha: params.headSha,
    comments: params.codexFallback?.comments ?? [],
    expectedBotUserId: params.codexFallback?.expectedBotUserId,
    expectedBotLogin: params.codexFallback?.expectedBotLogin,
    baseChangedAt: params.codexFallback?.baseChangedAt,
    claudeDisabledByFlag: flags.disabledByFlag,
    legOutcomes: flags.isCode
      ? params.codexFallback?.codeLegOutcomes
      : params.codexFallback?.securityLegOutcomes,
    missingPartitionIds: params.emptyFastPath
      ? ["pre-ai-fast-path"]
      : params.laneResult.missingPartitionIds,
    partitionFailureClasses: flags.isCode
      ? params.codexFallback?.codePartitionFailureClasses
      : params.codexFallback?.securityPartitionFailureClasses,
    totalPartitionCount: params.emptyFastPath ? 1 : params.totalPartitionCount,
  });
  if (decision.satisfied) {
    return {
      verdict: "pass",
      provenance: decision.provenance,
      stoppedAtLimit:
        !flags.disabledByFlag &&
        (!codexReviewFoundNothing(params.lane, params.codexFallback) ||
          params.codexFallback?.securityFindingOnHead),
    };
  }
  return evaluateFallbackTier3Degradation({
    lane: params.lane,
    decisionEligible: decision.eligible,
    decisionHasUnresolvedFindings: decision.hasUnresolvedFindings,
    decisionReason: decision.reason,
    codexRejection: describeCodexRejection(decision),
    emptyFastPath: params.emptyFastPath,
    hasNonMissingFailure: params.laneResult.hasNonMissingFailure,
    isSameRepo: Boolean(params.degradation?.isSameRepo ?? params.isSameRepo),
    flags,
    laneResultVerdict: params.laneResult.verdict,
    laneFailureReasons: params.laneFailureReasons,
    failureReasons: params.failureReasons,
    degradedReasons: params.degradedReasons,
  });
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
  const flags = resolveDisabledFlags(
    params.lane,
    params.codexFallback,
    params.degradation,
  );
  const emptyFastPath =
    flags.disabledByFlag &&
    params.totalPartitionCount === 0 &&
    params.laneResult.verdict === "fail";
  const onlyMissing =
    !params.laneResult.hasNonMissingFailure &&
    params.laneResult.missingPartitionIds.length > 0;
  const canAttempt =
    Boolean(params.codexFallback || flags.disabledByFlag) &&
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
    flags,
  });
}
