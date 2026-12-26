import { buildDecision } from "./decision-builder.ts";
import {
  hasExplicitCriticalSignal,
  isCriticalPathChange,
  isExplicitTrue,
  isOwnerReleaseValidForHead,
  shortSha,
} from "./stage-checks.ts";
import type {
  AiReviewStatusDecision,
  CommitStatusTarget,
  DependabotStatusInput,
  EvaluateAiReviewStatusInput,
  ResolvedAiReviewStatusConfig,
} from "./types.ts";

export interface DependabotEvaluationParams {
  readonly input: EvaluateAiReviewStatusInput;
  readonly headSha: string;
  readonly targets: readonly CommitStatusTarget[];
  readonly config: ResolvedAiReviewStatusConfig;
  readonly idempotentRetry: boolean;
  readonly hasCompletedStages?: boolean;
}

function resolveCriticalOrOwnerRelease(params: {
  readonly input: EvaluateAiReviewStatusInput;
  readonly headSha: string;
  readonly targets: readonly CommitStatusTarget[];
  readonly config: ResolvedAiReviewStatusConfig;
  readonly idempotentRetry: boolean;
  readonly failCode:
    | "dependabot-critical-hold"
    | "dependabot-switch-off-critical"
    | "dependabot-daily-limit-critical";
  readonly failDescription: string;
  readonly failNote: string;
  readonly releasePrefix: string;
}): AiReviewStatusDecision {
  if (isOwnerReleaseValidForHead(params.input.ownerRelease, params.headSha)) {
    const actor = params.input.ownerRelease?.actorLogin ?? "owner";
    return buildDecision({
      action: "publish",
      state: "success",
      reasonCode: "owner-release-cleared",
      description: `${params.releasePrefix} released by ${actor} for ${shortSha(params.headSha)}`,
      targets: params.targets,
      config: params.config,
      idempotentRetry: params.idempotentRetry,
      auditNotes: [params.input.ownerRelease?.reason ?? "Owner release verified"],
    });
  }
  return buildDecision({
    action: "publish",
    state: "failure",
    reasonCode: params.failCode,
    description: params.failDescription,
    targets: params.targets,
    config: params.config,
    requiresFreshReview: true,
    idempotentRetry: params.idempotentRetry,
    auditNotes: [params.failNote],
  });
}

function evaluateDependabotLowRisk(
  params: DependabotEvaluationParams,
  dep: DependabotStatusInput,
): AiReviewStatusDecision {
  if (!isExplicitTrue(dep.commitsVerified)) {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "dependabot-commits-unverified",
      description: "Dependabot low-risk auto-skip requires verified commits; failing closed",
      targets: params.targets,
      config: params.config,
      requiresFreshReview: true,
      idempotentRetry: params.idempotentRetry,
      auditNotes: ["commitsVerified !== true; refusing low-risk auto-skip"],
    });
  }
  if (hasExplicitCriticalSignal(params.input)) {
    return resolveCriticalOrOwnerRelease({
      ...params,
      failCode: "dependabot-critical-hold",
      failDescription: "Dependabot update touches critical path; AI or owner review required",
      failNote: "Critical or security-sensitive path cannot use low-risk auto-skip",
      releasePrefix: "Dependabot critical path",
    });
  }
  return buildDecision({
    action: "publish",
    state: "success",
    reasonCode: "dependabot-low-risk-skip",
    description: "Dependabot low-risk update verified and exempt from AI review",
    targets: params.targets,
    config: params.config,
    idempotentRetry: params.idempotentRetry,
    auditNotes: ["Verified low-risk Dependabot update"],
  });
}

function evaluateDependabotSwitchOff(
  params: DependabotEvaluationParams,
  isCritical: boolean,
): AiReviewStatusDecision {
  if (isCritical) {
    return resolveCriticalOrOwnerRelease({
      ...params,
      failCode: "dependabot-switch-off-critical",
      failDescription: "Dependabot review switch off on critical path; human review required",
      failNote: "Dependabot review switch off on critical path (fail-closed)",
      releasePrefix: "Dependabot critical path",
    });
  }
  return buildDecision({
    action: "publish",
    state: "success",
    reasonCode: "dependabot-switch-off",
    description: "Dependabot AI review switch off (non-critical fail-open)",
    targets: params.targets,
    config: params.config,
    idempotentRetry: params.idempotentRetry,
    auditNotes: ["Dependabot review switch off on non-critical path"],
  });
}

function evaluateDependabotDailyLimit(
  params: DependabotEvaluationParams,
  isCritical: boolean,
  effectiveLimit: number,
): AiReviewStatusDecision {
  if (isCritical) {
    return resolveCriticalOrOwnerRelease({
      ...params,
      failCode: "dependabot-daily-limit-critical",
      failDescription: `Dependabot daily limit (${effectiveLimit}) reached on critical path; human review required`,
      failNote: `Dependabot daily review cap (${effectiveLimit}) reached on critical path`,
      releasePrefix: "Dependabot daily-limit hold",
    });
  }
  return buildDecision({
    action: "publish",
    state: "success",
    reasonCode: "dependabot-daily-limit-fail-open",
    description: `Dependabot daily limit (${effectiveLimit}) reached (non-critical fail-open)`,
    targets: params.targets,
    config: params.config,
    idempotentRetry: params.idempotentRetry,
    auditNotes: [`Dependabot daily review cap (${effectiveLimit}) reached on non-critical path`],
  });
}

function resolveEffectiveDailyLimit(
  dep: DependabotStatusInput,
  config: ResolvedAiReviewStatusConfig,
): number {
  return typeof dep.dailyLimit === "number" && dep.dailyLimit > 0
    ? dep.dailyLimit
    : config.dependabotDailyLimit;
}

export function evaluateDependabotShortCircuit(
  params: DependabotEvaluationParams,
): AiReviewStatusDecision | null {
  const dep = params.input.dependabot;
  if (!dep?.isDependabot) return null;

  const effectiveLimit = resolveEffectiveDailyLimit(dep, params.config);
  const reachedDailyLimit =
    dep.outcome === "daily-limit-reached" ||
    (dep.outcome !== "reviewed" &&
      !params.hasCompletedStages &&
      typeof dep.dailyReviewCount === "number" &&
      dep.dailyReviewCount >= effectiveLimit);

  if (dep.outcome === "reviewed" || (dep.outcome === undefined && !reachedDailyLimit)) {
    return null;
  }

  if (!isExplicitTrue(dep.commitsVerified)) {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "dependabot-commits-unverified",
      description: "Dependabot commits unverified; fail-closed until full AI or owner review",
      targets: params.targets,
      config: params.config,
      requiresFreshReview: true,
      idempotentRetry: params.idempotentRetry,
      auditNotes: ["Dependabot commit provenance verification required (commitsVerified !== true)"],
    });
  }

  if (dep.outcome === "low-risk-auto-skip") {
    return evaluateDependabotLowRisk(params, dep);
  }
  const isCritical = isCriticalPathChange(params.input);
  if (dep.outcome === "switch-off") {
    return evaluateDependabotSwitchOff(params, isCritical);
  }
  if (reachedDailyLimit) {
    return evaluateDependabotDailyLimit(params, isCritical, effectiveLimit);
  }
  return null;
}
