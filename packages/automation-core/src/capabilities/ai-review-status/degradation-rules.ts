import { buildDecision } from "./decision-builder.ts";
import {
  isCriticalPathChange,
  isOwnerReleaseValidForHead,
  type StageAnalysis,
  shortSha,
} from "./stage-checks.ts";
import type {
  AiReviewStatusDecision,
  CommitStatusTarget,
  EvaluateAiReviewStatusInput,
  ResolvedAiReviewStatusConfig,
} from "./types.ts";

export interface DegradationEvaluationParams {
  readonly input: EvaluateAiReviewStatusInput;
  readonly headSha: string;
  readonly stageAnalysis: StageAnalysis | null;
  readonly targets: readonly CommitStatusTarget[];
  readonly config: ResolvedAiReviewStatusConfig;
  readonly idempotentRetry: boolean;
}

function evaluateCriticalDegradation(
  params: DegradationEvaluationParams,
  kindLabel: string,
  notes: readonly string[],
): AiReviewStatusDecision {
  if (params.config.criticalPathDegradedPolicy === "fail-open") {
    return buildDecision({
      action: "publish",
      state: "success",
      reasonCode: "degraded-critical-fail-open",
      description: `AI review degraded (${kindLabel}) on critical path; configured fail-open`,
      targets: params.targets,
      config: params.config,
      idempotentRetry: params.idempotentRetry,
      auditNotes: notes,
    });
  }
  if (isOwnerReleaseValidForHead(params.input.ownerRelease, params.headSha)) {
    const actor = params.input.ownerRelease?.actorLogin ?? "owner";
    return buildDecision({
      action: "publish",
      state: "success",
      reasonCode: "owner-release-cleared",
      description: `AI review degraded (${kindLabel}) on critical path; released by ${actor} for ${shortSha(params.headSha)}`,
      targets: params.targets,
      config: params.config,
      idempotentRetry: params.idempotentRetry,
      auditNotes: [...notes, params.input.ownerRelease?.reason ?? "Owner release verified"],
    });
  }
  return buildDecision({
    action: "publish",
    state: "failure",
    reasonCode: "degraded-critical-fail-closed",
    description: `AI review unavailable (${kindLabel}) on critical path; fail-closed`,
    targets: params.targets,
    config: params.config,
    requiresFreshReview: true,
    idempotentRetry: params.idempotentRetry,
    auditNotes: notes,
  });
}

export function evaluateDegradationPath(
  params: DegradationEvaluationParams,
): AiReviewStatusDecision | null {
  const explicitKind = params.input.degradation?.kind ?? "none";
  const hasStageDegradation = (params.stageAnalysis?.degradedStages.length ?? 0) > 0;
  if (params.stageAnalysis !== null && !hasStageDegradation) return null;
  if (explicitKind === "none" && !hasStageDegradation) return null;

  const kindLabel = explicitKind === "none" ? "degraded-stage" : explicitKind;
  const notes = [
    ...(params.stageAnalysis?.notes ?? []),
    ...(params.input.degradation?.reason ? [params.input.degradation.reason] : []),
  ];

  if (isCriticalPathChange(params.input)) {
    return evaluateCriticalDegradation(params, kindLabel, notes);
  }

  if (params.config.nonCriticalPathDegradedPolicy === "fail-closed") {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "degraded-fail-closed",
      description: `AI review unavailable (${kindLabel}); fail-closed by configuration`,
      targets: params.targets,
      config: params.config,
      requiresFreshReview: true,
      idempotentRetry: params.idempotentRetry,
      auditNotes: notes,
    });
  }

  return buildDecision({
    action: "publish",
    state: "success",
    reasonCode: "degraded-non-critical-fail-open",
    description: `AI review degraded (${kindLabel}); fail-open on non-critical path`,
    targets: params.targets,
    config: params.config,
    idempotentRetry: params.idempotentRetry,
    auditNotes: notes,
  });
}
