import { buildDecision, resolveTargets } from "./decision-builder.ts";
import { evaluateDegradationPath } from "./degradation-rules.ts";
import { evaluateDependabotShortCircuit } from "./dependabot-rules.ts";
import { evaluateHoldOrPass, hasExplicitHold, type OutcomeRuleContext } from "./outcome-rules.ts";
import {
  analyzeReviewStages,
  hasExplicitCriticalSignal,
  isExplicitFalse,
  isExplicitTrue,
  normalizeSha40,
  resolveAiReviewStatusConfig,
  shortSha,
} from "./stage-checks.ts";
import type {
  AiReviewStatusConfig,
  AiReviewStatusDecision,
  EvaluateAiReviewStatusInput,
} from "./types.ts";

type RuleContext = OutcomeRuleContext;

function evaluateRetargetGuard(ctx: RuleContext): AiReviewStatusDecision | null {
  const currentBase = (ctx.input.currentBaseRef ?? "").trim();
  const reviewedBase = (ctx.input.reviewedBaseRef ?? "").trim();
  const baseMismatch = currentBase !== "" && reviewedBase !== "" && currentBase !== reviewedBase;
  if (!baseMismatch && !ctx.input.retargetedWithoutReview) return null;
  const detail = baseMismatch
    ? `Base branch changed (${reviewedBase} -> ${currentBase}); fresh AI review required`
    : "Pull request retargeted without a review on the current base branch; fresh AI review required";
  return buildDecision({
    action: "publish",
    state: ctx.config.retargetState,
    reasonCode: "base-ref-retargeted",
    description: detail,
    targets: ctx.targets,
    config: ctx.config,
    requiresFreshReview: true,
    idempotentRetry: ctx.idempotentRetry,
    auditNotes: [detail],
  });
}

function evaluatePartialSingleStage(ctx: RuleContext): AiReviewStatusDecision | null {
  const requestedStage =
    typeof ctx.input.requestedStage === "string" ? ctx.input.requestedStage.trim() : "";
  const isPartial =
    ctx.input.executionScope === "single-stage" ||
    (requestedStage !== "" && requestedStage !== "all");
  if (!isPartial) return null;
  const scopeLabel = requestedStage || "single-stage";
  if (ctx.config.partialManualReviewPolicy === "pending") {
    return buildDecision({
      action: "publish",
      state: "pending",
      reasonCode: "partial-single-stage-review",
      description: `Partial review (${scopeLabel}) cannot satisfy required AI Review; full review required`,
      targets: ctx.targets,
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: [`Single-stage manual review (${scopeLabel}) marked pending`],
    });
  }
  return buildDecision({
    action: "skip",
    state: null,
    reasonCode: "partial-single-stage-review",
    description: `Skipped publishing status for partial single-stage review (${scopeLabel})`,
    targets: [],
    config: ctx.config,
    requiresFreshReview: true,
    idempotentRetry: ctx.idempotentRetry,
    auditNotes: [
      `Single-stage review (${scopeLabel}) must not overwrite or satisfy full AI Review status`,
    ],
  });
}

function evaluateMergeGroupPropagation(
  ctx: RuleContext,
  mergeGroupMismatch: boolean,
): AiReviewStatusDecision | null {
  const mg = ctx.input.mergeGroup;
  if (!mg) return null;
  if (mergeGroupMismatch) {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "merge-group-sha-mismatch",
      description: "Merge queue commit does not match verified PR head SHA; failing closed",
      targets: ctx.targets,
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: [
        `mergeGroup.verifiedPrHeadSha (${mg.verifiedPrHeadSha}) does not match headSha (${ctx.input.headSha})`,
      ],
    });
  }
  if (mg.verifiedPrStatusState === undefined) return null;
  const propagatedState = mg.verifiedPrStatusState;
  const prShort = shortSha(normalizeSha40(mg.verifiedPrHeadSha));
  const description =
    mg.verifiedPrDescription ??
    `Merge queue status propagated (${propagatedState}) from verified PR head ${prShort}`;
  return buildDecision({
    action: "publish",
    state: propagatedState,
    reasonCode: "merge-group-propagated",
    description,
    targets: ctx.targets,
    config: ctx.config,
    requiresFreshReview: propagatedState !== "success",
    idempotentRetry: ctx.idempotentRetry,
    auditNotes: [
      `Propagated verified PR head ${prShort} status '${propagatedState}' onto merge_group`,
    ],
  });
}

function evaluateExemptBot(ctx: RuleContext): AiReviewStatusDecision | null {
  const exempt = ctx.input.exemptBot;
  if (!exempt || isExplicitFalse(exempt.candidate)) return null;
  if (isExplicitTrue(exempt.exemptBotVerified)) {
    const kind = exempt.botKind ?? "exempt-bot";
    return buildDecision({
      action: "publish",
      state: "success",
      reasonCode: "exempt-bot-verified",
      description: `AI review exempt (verified ${kind})`,
      targets: ctx.targets,
      config: ctx.config,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: [exempt.verificationReason ?? `strict exemption verification passed for ${kind}`],
    });
  }
  const loginHint = exempt.rawLogin ? ` for '${exempt.rawLogin}'` : "";
  return buildDecision({
    action: "publish",
    state: "failure",
    reasonCode: "exempt-bot-unverified",
    description: "Exempt bot verification failed closed; strict exemption check required",
    targets: ctx.targets,
    config: ctx.config,
    requiresFreshReview: true,
    idempotentRetry: ctx.idempotentRetry,
    auditNotes: [
      exempt.verificationReason ??
        `raw login match${loginHint} without strict exemption verification; failing closed`,
    ],
  });
}

function evaluateLifecycleGuards(ctx: RuleContext): AiReviewStatusDecision | null {
  if (!isExplicitTrue(ctx.input.isSameRepo) || isExplicitFalse(ctx.input.authorTrusted)) {
    const cause = isExplicitTrue(ctx.input.isSameRepo)
      ? "untrusted PR author"
      : "cross-repository fork PR";
    return buildDecision({
      action: "skip",
      state: null,
      reasonCode: "untrusted-fork-or-author",
      description: `No AI Review status published for ${cause}; only an owner can merge`,
      targets: [],
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: [
        `Skipped commit status publication for ${cause} so required check remains unmet for non-owners`,
      ],
    });
  }

  const supersededSha = normalizeSha40(ctx.input.supersededByHeadSha);
  if (supersededSha !== "" && supersededSha !== ctx.headSha) {
    return buildDecision({
      action: "skip",
      state: null,
      reasonCode: "head-sha-superseded",
      description: `Head ${shortSha(ctx.headSha)} superseded by ${shortSha(supersededSha)}`,
      targets: [],
      config: ctx.config,
      requiresFreshReview: false,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: [`Skipped stale commit ${ctx.headSha}; superseded by ${supersededSha}`],
    });
  }

  if (isExplicitTrue(ctx.input.isDraft)) {
    if (ctx.config.draftMode === "pending") {
      return buildDecision({
        action: "publish",
        state: "pending",
        reasonCode: "draft-pr",
        description: "Draft PR: AI review runs once marked ready for review",
        targets: ctx.targets,
        config: ctx.config,
        requiresFreshReview: true,
        idempotentRetry: ctx.idempotentRetry,
        auditNotes: ["Draft PR marked pending until ready_for_review"],
      });
    }
    return buildDecision({
      action: "skip",
      state: null,
      reasonCode: "draft-pr",
      description: "Draft PR: skipped publishing AI Review status until marked ready",
      targets: [],
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: ["Skipped commit status publication while PR is in draft state"],
    });
  }

  return evaluateRetargetGuard(ctx) ?? evaluatePartialSingleStage(ctx);
}

function evaluateStageFailureOrSkip(
  ctx: RuleContext,
  stageAnalysis: ReturnType<typeof analyzeReviewStages> | null,
): AiReviewStatusDecision | null {
  if (stageAnalysis && stageAnalysis.failedStages.length > 0) {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "stage-failed",
      description: `AI review failed in stage(s): ${stageAnalysis.failedStages.join(", ")}`,
      targets: ctx.targets,
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: stageAnalysis.notes,
    });
  }
  if (ctx.input.pipelineOutcome === "fail") {
    return evaluateHoldOrPass(ctx, stageAnalysis);
  }
  if (
    ctx.input.pipelineOutcome !== undefined &&
    ctx.input.pipelineOutcome !== "pass" &&
    ctx.input.pipelineOutcome !== "hold"
  ) {
    return evaluateHoldOrPass(ctx, stageAnalysis);
  }
  if (
    ctx.input.policyTier !== undefined &&
    ctx.input.policyTier !== "allow" &&
    ctx.input.policyTier !== "allow-with-digest" &&
    ctx.input.policyTier !== "hold-critical"
  ) {
    return evaluateHoldOrPass(ctx, stageAnalysis);
  }
  return null;
}

function evaluatePostDependabotStages(
  ctx: RuleContext,
  stageAnalysis: ReturnType<typeof analyzeReviewStages> | null,
): AiReviewStatusDecision {
  if (stageAnalysis && stageAnalysis.unexpectedSkippedStages.length > 0) {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "unexpected-stage-skip",
      description: `Required AI review stage(s) skipped unexpectedly: ${stageAnalysis.unexpectedSkippedStages.join(", ")}`,
      targets: ctx.targets,
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: stageAnalysis.notes,
    });
  }
  if (!stageAnalysis && (ctx.input.degradation?.kind ?? "none") === "none") {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "unexpected-stage-skip",
      description: "No per-stage verdicts supplied; failing closed",
      targets: ctx.targets,
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: ["Per-stage verdicts are required; coarse pipelineOutcome alone cannot pass"],
    });
  }
  if (hasExplicitHold(ctx.input, stageAnalysis)) {
    return evaluateHoldOrPass(ctx, stageAnalysis);
  }
  const degradationDecision = evaluateDegradationPath({ ...ctx, stageAnalysis });
  if (degradationDecision) return degradationDecision;

  if (!stageAnalysis) {
    return buildDecision({
      action: "publish",
      state: "failure",
      reasonCode: "unexpected-stage-skip",
      description: "No per-stage verdicts supplied; failing closed",
      targets: ctx.targets,
      config: ctx.config,
      requiresFreshReview: true,
      idempotentRetry: ctx.idempotentRetry,
      auditNotes: ["Per-stage verdicts are required; coarse pipelineOutcome alone cannot pass"],
    });
  }
  return evaluateHoldOrPass(ctx, stageAnalysis);
}

export function evaluateAiReviewStatus(
  input: EvaluateAiReviewStatusInput,
  config?: AiReviewStatusConfig,
): AiReviewStatusDecision {
  const resolvedConfig = resolveAiReviewStatusConfig(config, input.targetUrl);
  const headSha = normalizeSha40(input.headSha);
  const idempotentRetry = Boolean(
    input.triggerKind === "status-retry" ||
      input.priorStatusAttemptFailed ||
      input.priorStatusMissing,
  );
  const { targets, mismatch: mergeGroupMismatch } = resolveTargets(input, headSha);

  if (targets.length === 0) {
    return buildDecision({
      action: "skip",
      state: null,
      reasonCode: "invalid-head-sha",
      description: "Cannot publish AI Review status without a valid 40-hex commit SHA",
      targets: [],
      config: resolvedConfig,
      requiresFreshReview: true,
      idempotentRetry,
      auditNotes: ["Expected a valid 40-hex headSha (or mergeGroup.headSha)"],
    });
  }

  const ctx: RuleContext = { input, headSha, targets, config: resolvedConfig, idempotentRetry };
  const earlyDecision =
    evaluateLifecycleGuards(ctx) ?? evaluateMergeGroupPropagation(ctx, mergeGroupMismatch);
  if (earlyDecision) return earlyDecision;

  const failClosedSecuritySensitive =
    hasExplicitCriticalSignal(input) || input.securitySensitive === undefined;
  const stageAnalysis = input.stages
    ? analyzeReviewStages(input.stages, failClosedSecuritySensitive, input.degradation)
    : null;
  const hardFailure = evaluateStageFailureOrSkip(ctx, stageAnalysis);
  if (hardFailure) return hardFailure;

  const hasHold = hasExplicitHold(input, stageAnalysis);
  if (!hasHold && input.policyTier !== "hold-critical") {
    const exemptDecision = evaluateExemptBot(ctx);
    if (exemptDecision) return exemptDecision;
  }

  const hasCompletedStages =
    stageAnalysis !== null &&
    stageAnalysis.unexpectedSkippedStages.length === 0 &&
    stageAnalysis.degradedStages.length === 0;
  const dependabotDecision = hasHold
    ? null
    : evaluateDependabotShortCircuit({ ...ctx, hasCompletedStages });
  if (dependabotDecision) return dependabotDecision;

  return evaluatePostDependabotStages(ctx, stageAnalysis);
}
