/**
 * Pure Tier-3 graceful degradation policy ("pre-AI deterministic-only mode") for
 * same-repo PRs when Factory is OFF, stage review is disabled, or all AI providers
 * (including Codex App fallback) are disabled or quota-exhausted.
 * Fork PRs (`!isSameRepo`), real AI findings, and Codex `has_unresolved_findings`
 * ALWAYS remain strictly fail-closed.
 * Zero Node builtins, zero I/O.
 */

import { evaluateCodexFallbackForStage } from "./codex-fallback.ts";
import type {
  CodexFallbackInput,
  DegradationContextInput,
  SpecArtifactData,
  StageLegOutcomeInput,
} from "./verdict-types.ts";

export const FACTORY_OFF_DETERMINISTIC_PROVENANCE = "factory-off-deterministic";
export const DEGRADED_DETERMINISTIC_PROVENANCE = "degraded-deterministic";

const QUOTA_FAILURE_CLASSES = new Set(["rate-limit", "credit-stop"]);

export interface StageDegradationDecision {
  readonly degraded: boolean;
  readonly provenance: string;
  readonly reason: string;
}

export interface ResolveStageDegradationParams {
  readonly lane: "code-review" | "security-review" | "spec-verify";
  readonly isSameRepo: boolean;
  readonly factoryLanesOff: boolean;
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
        leg.handoff === true ||
        String(leg.failureClass || leg.laneClass || "").trim() !== ""),
  );
  if (executed.length === 0) return false;
  return executed.every((leg) =>
    QUOTA_FAILURE_CLASSES.has(
      String(leg.failureClass || leg.laneClass || "").trim(),
    ),
  );
}

/**
 * Return true when any executed leg failed with a non-quota error class
 * (such as timeout, crash, or auth) that must remain strictly fail-closed.
 */
function hasNonQuotaLegFailure(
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
    factoryLanesOff,
    stageReviewDisabled,
    providerDisabled,
    quotaExhausted,
    codexHasUnresolvedFindings,
    hasNonMissingFailure,
  } = params;

  if (!isSameRepo || hasNonMissingFailure || codexHasUnresolvedFindings) {
    return Object.freeze({ degraded: false, provenance: "", reason: "" });
  }

  if (factoryLanesOff) {
    return Object.freeze({
      degraded: true,
      provenance: FACTORY_OFF_DETERMINISTIC_PROVENANCE,
      reason: `${lane} skipped (Factory lanes OFF; pre-AI deterministic-only mode)`,
    });
  }

  if (stageReviewDisabled) {
    return Object.freeze({
      degraded: true,
      provenance: FACTORY_OFF_DETERMINISTIC_PROVENANCE,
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

/**
 * Reconcile a reduced review lane through Tier-2 Codex fallback and Tier-3
 * deterministic-only degradation (strictly same-repo and never over findings).
 */
export function resolveStageWithCodexFallback(params: {
  readonly lane: "code-review" | "security-review";
  readonly headSha: string;
  readonly totalShardCount: number;
  readonly laneResult: {
    readonly verdict: string;
    readonly missingShardIds: readonly string[];
    readonly hasNonMissingFailure: boolean;
  };
  readonly laneFailureReasons: readonly string[];
  readonly failureReasons: string[];
  readonly degradedReasons?: string[] | undefined;
  readonly codexFallback?: CodexFallbackInput | undefined;
  readonly degradation?: DegradationContextInput | undefined;
  readonly isSameRepo?: boolean | undefined;
}): { readonly verdict: string; readonly provenance: string } {
  const {
    lane,
    headSha,
    totalShardCount,
    laneResult,
    laneFailureReasons,
    failureReasons,
    degradedReasons,
    codexFallback,
    degradation,
    isSameRepo = false,
  } = params;
  const isCode = lane === "code-review";
  const factoryLanesOff = Boolean(degradation?.factoryLanesOff);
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
  const disabledByFlag = Boolean(
    (isCode
      ? codexFallback?.codeClaudeDisabled
      : codexFallback?.securityClaudeDisabled) ||
      factoryLanesOff ||
      stageReviewDisabled ||
      providerDisabled,
  );
  const isDisabledEmptyPartitionFastPath =
    disabledByFlag && totalShardCount === 0 && laneResult.verdict === "fail";
  const hasOnlyMissingShards =
    !laneResult.hasNonMissingFailure && laneResult.missingShardIds.length > 0;
  const canEvaluateFallbackOrDegradation =
    (codexFallback || disabledByFlag) &&
    laneResult.verdict === "fail" &&
    (hasOnlyMissingShards || isDisabledEmptyPartitionFastPath);
  if (canEvaluateFallbackOrDegradation) {
    const decision = evaluateCodexFallbackForStage({
      lane,
      headSha,
      comments: codexFallback?.comments ?? [],
      expectedBotUserId: codexFallback?.expectedBotUserId,
      expectedBotLogin: codexFallback?.expectedBotLogin,
      claudeDisabledByFlag: disabledByFlag,
      legOutcomes: isCode
        ? codexFallback?.codeLegOutcomes
        : codexFallback?.securityLegOutcomes,
      missingShardIds: isDisabledEmptyPartitionFastPath
        ? ["pre-ai-fast-path"]
        : laneResult.missingShardIds,
      shardFailureClasses: isCode
        ? codexFallback?.codeShardFailureClasses
        : codexFallback?.securityShardFailureClasses,
      totalShardCount: isDisabledEmptyPartitionFastPath ? 1 : totalShardCount,
    });
    if (decision.satisfied) {
      return { verdict: "pass", provenance: decision.provenance };
    }
    const hasHardLaneFailure =
      (!isDisabledEmptyPartitionFastPath && laneResult.hasNonMissingFailure) ||
      !decision.eligible;
    const tier3 = resolveStageDegradation({
      lane,
      isSameRepo: Boolean(degradation?.isSameRepo ?? isSameRepo),
      factoryLanesOff,
      stageReviewDisabled,
      providerDisabled,
      quotaExhausted: decision.eligible && !disabledByFlag,
      codexHasUnresolvedFindings: decision.hasUnresolvedFindings,
      hasNonMissingFailure: hasHardLaneFailure,
    });
    if (tier3.degraded) {
      if (degradedReasons && tier3.reason) degradedReasons.push(tier3.reason);
      return { verdict: "skip", provenance: tier3.provenance };
    }
    failureReasons.push(...laneFailureReasons);
    if (decision.eligible && decision.reason) {
      failureReasons.push(decision.reason);
    }
    return { verdict: laneResult.verdict, provenance: "" };
  }
  failureReasons.push(...laneFailureReasons);
  return { verdict: laneResult.verdict, provenance: "" };
}

/**
 * Reduce `spec-verify` outcome with optional Tier-3 degradation for same-repo PRs.
 */
export function reduceSpecVerifyStage(params: {
  readonly headSha: string;
  readonly specSkip: boolean;
  readonly runSpecVerify: boolean;
  readonly specResult: string;
  readonly specArtifactData: SpecArtifactData | null;
  readonly isSameRepo: boolean;
  readonly degradation?: DegradationContextInput | undefined;
  readonly failureReasons: string[];
  readonly degradedReasons: string[];
}): {
  readonly specStatus: string;
  readonly specProvenance: string;
  readonly verifyHold: boolean;
} {
  const {
    headSha,
    specSkip,
    runSpecVerify,
    specResult,
    specArtifactData,
    isSameRepo,
    degradation,
    failureReasons,
    degradedReasons,
  } = params;
  if (specSkip && !runSpecVerify) {
    return { specStatus: "skip", specProvenance: "", verifyHold: false };
  }
  if (specResult === "success" && specArtifactData?.head_sha === headSha) {
    const criteria = Array.isArray(specArtifactData.criteria_checked)
      ? specArtifactData.criteria_checked
      : [];
    const allPassed =
      criteria.length > 0 &&
      criteria.every(
        (c) =>
          c.status === "pass" &&
          c.exit_code === 0 &&
          typeof c.proof_command === "string" &&
          c.proof_command.trim() !== "",
      );
    if (allPassed && specArtifactData.verdict === "pass") {
      return { specStatus: "pass", specProvenance: "", verifyHold: false };
    }
    if (
      specArtifactData.verdict === "fail" ||
      criteria.some((c) => c.status === "fail")
    ) {
      failureReasons.push("spec-verify failed criteria check");
      return { specStatus: "fail", specProvenance: "", verifyHold: true };
    }
    return { specStatus: "hold", specProvenance: "", verifyHold: true };
  }
  if (specArtifactData === null) {
    const specTier3 = resolveStageDegradation({
      lane: "spec-verify",
      isSameRepo,
      factoryLanesOff: Boolean(degradation?.factoryLanesOff),
      stageReviewDisabled: false,
      providerDisabled: Boolean(degradation?.specProviderDisabled),
      quotaExhausted: isQuotaOnlyLegFailure(degradation?.specLegOutcomes),
      codexHasUnresolvedFindings: false,
      hasNonMissingFailure: hasNonQuotaLegFailure(degradation?.specLegOutcomes),
    });
    if (specTier3.degraded) {
      if (specTier3.reason) degradedReasons.push(specTier3.reason);
      return {
        specStatus: "skip",
        specProvenance: specTier3.provenance,
        verifyHold: false,
      };
    }
  }
  return { specStatus: "hold", specProvenance: "", verifyHold: true };
}
