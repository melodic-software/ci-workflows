import { buildDecision } from "./decision-builder.ts";
import {
  isExplicitTrue,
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

export interface OutcomeRuleContext {
  readonly input: EvaluateAiReviewStatusInput;
  readonly headSha: string;
  readonly targets: readonly CommitStatusTarget[];
  readonly config: ResolvedAiReviewStatusConfig;
  readonly idempotentRetry: boolean;
}

export function hasExplicitHold(
  input: EvaluateAiReviewStatusInput,
  stageAnalysis: StageAnalysis | null,
): boolean {
  return (
    isExplicitTrue(input.mergeRiskHold) ||
    isExplicitTrue(input.verifyHold) ||
    input.pipelineOutcome === "hold" ||
    (stageAnalysis?.heldStages.length ?? 0) > 0
  );
}

function hasActiveHold(
  input: EvaluateAiReviewStatusInput,
  stageAnalysis: StageAnalysis | null,
): boolean {
  return input.policyTier === "hold-critical" || hasExplicitHold(input, stageAnalysis);
}

function evaluateActiveHold(
  ctx: OutcomeRuleContext,
  notes: readonly string[],
): AiReviewStatusDecision {
  if (isOwnerReleaseValidForHead(ctx.input.ownerRelease, ctx.headSha)) {
    const actor = ctx.input.ownerRelease?.actorLogin ?? "owner";
    return buildDecision({
      action: "publish",
      state: "success",
      reasonCode: "owner-release-cleared",
      description: `AI review passed (hold released by ${actor} for ${shortSha(ctx.headSha)})`,
      targets: ctx.targets,
      config: ctx.config,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: [...notes, ctx.input.ownerRelease?.reason ?? "Owner release verified"],
    });
  }
  const shaHint = shortSha(ctx.headSha);
  return buildDecision({
    action: "publish",
    state: ctx.config.holdState,
    reasonCode: "hold-critical",
    description: `AI review hold (hold-critical): owner release required for ${shaHint}`,
    targets: ctx.targets,
    config: ctx.config,
    requiresFreshReview: true,
    idempotentRetry: ctx.idempotentRetry,
    auditNotes:
      notes.length > 0 ? notes : [`hold-critical requires SHA-bound owner release for ${shaHint}`],
  });
}

export function evaluateHoldOrPass(
  ctx: OutcomeRuleContext,
  stageAnalysis: StageAnalysis | null,
): AiReviewStatusDecision {
  const notes = [...(stageAnalysis?.notes ?? []), ...(ctx.input.holdReasons ?? [])];
  if (ctx.input.pipelineOutcome === "fail") {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "pipeline-failed",
      description: "AI review pipeline failed",
      targets: ctx.targets,
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: notes.length > 0 ? notes : ["pipelineOutcome reported fail"],
    });
  }

  if (hasActiveHold(ctx.input, stageAnalysis)) {
    return evaluateActiveHold(ctx, notes);
  }

  if (ctx.input.pipelineOutcome !== undefined && ctx.input.pipelineOutcome !== "pass") {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "pipeline-failed",
      description: `AI review pipeline reported unrecognized outcome '${String(ctx.input.pipelineOutcome)}'`,
      targets: ctx.targets,
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: [
        ...notes,
        `unrecognized pipelineOutcome '${String(ctx.input.pipelineOutcome)}'; failing closed`,
      ],
    });
  }

  if (
    ctx.input.policyTier !== undefined &&
    ctx.input.policyTier !== "allow" &&
    ctx.input.policyTier !== "allow-with-digest" &&
    ctx.input.policyTier !== "hold-critical"
  ) {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "pipeline-failed",
      description: `AI review reported unrecognized policyTier '${String(ctx.input.policyTier)}'`,
      targets: ctx.targets,
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: [
        ...notes,
        `unrecognized policyTier '${String(ctx.input.policyTier)}'; failing closed`,
      ],
    });
  }

  if (ctx.input.policyTier === "allow-with-digest") {
    return buildDecision({
      action: "publish",
      state: "success",
      reasonCode: "allow-with-digest",
      description: "AI review passed (allow-with-digest; async risk digest recorded)",
      targets: ctx.targets,
      config: ctx.config,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: notes.length > 0 ? notes : ["Non-critical change routed to async risk digest"],
    });
  }

  return buildDecision({
    action: "publish",
    state: "success",
    reasonCode: "review-passed",
    description: "AI review passed",
    targets: ctx.targets,
    config: ctx.config,
    idempotentRetry: ctx.idempotentRetry,
    auditNotes: notes.length > 0 ? notes : ["All required AI review stages passed"],
  });
}
