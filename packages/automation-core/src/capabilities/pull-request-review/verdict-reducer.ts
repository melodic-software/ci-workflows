import { type ResolvedReviewStage, resolveStageWithCodexFallback } from "./degradation.ts";
import { summarizeFindings } from "./finding-summary.ts";
import { isDependabotCarryForwardDisallowed } from "./incremental-review.ts";
import { selectReducedJudgeProvenance } from "./judge-provenance.ts";
import { evaluateMergeRiskHold, isReleasedByOwner } from "./merge-risk-hold.ts";
import {
  normalizeReviewedPath,
  reducePartitionLane,
  validatePartitionReviewOutput,
} from "./partition-verdict.ts";
import {
  countLaneFindings,
  failedContextStageState,
  releasedStageState,
  selectHeldReview,
  shouldRouteSemanticClassifier,
} from "./review-stage-verdicts.ts";
import {
  hasBlockingFinding,
  routeSemanticClassifierOutcome,
  SECURITY_HOLD_REASON,
} from "./semantic-classifier-routing.ts";
import { reduceSpecVerifyStage } from "./spec-verify-degradation.ts";
import { routeSpecVerifyOutcome } from "./spec-verify-mode.ts";
import type {
  CoverageMode,
  IndexedPartitionContract,
  PartitionVerdictEntry,
  ReducedPipelineVerdicts,
  ReducePrPipelineVerdictsParams,
  ReviewFindingRecord,
} from "./verdict-types.ts";

export type * from "./verdict-types.ts";
export { normalizeReviewedPath, validatePartitionReviewOutput };

function resolvePartitionedReviewStage(params: {
  readonly lane: "code-review" | "security-review";
  readonly partitions: readonly IndexedPartitionContract[];
  readonly verdictsByPartition: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
  readonly failureReasons: string[];
  readonly degradedReasons: string[];
  readonly findingsOut: ReviewFindingRecord[];
  readonly codexFallback?: ReducePrPipelineVerdictsParams["codexFallback"];
  readonly degradation?: ReducePrPipelineVerdictsParams["degradation"];
  readonly isSameRepo: boolean;
}): ResolvedReviewStage {
  const laneFailureReasons: string[] = [];
  const laneRes = reducePartitionLane({
    lane: params.lane,
    partitions: params.partitions,
    verdictsByPartition: params.verdictsByPartition,
    headSha: params.headSha,
    expectedCoverageMode: params.expectedCoverageMode,
    failureReasons: laneFailureReasons,
    findingsOut: params.findingsOut,
  });
  return resolveStageWithCodexFallback({
    lane: params.lane,
    headSha: params.headSha,
    totalPartitionCount: params.partitions.length,
    laneResult: laneRes,
    laneFailureReasons,
    failureReasons: params.failureReasons,
    degradedReasons: params.degradedReasons,
    codexFallback: params.codexFallback,
    degradation: params.degradation,
    isSameRepo: params.isSameRepo,
  });
}

function initialStageOutcome(
  carriedForward?: ReducePrPipelineVerdictsParams["codeCarriedForward"],
): { verdict: string; provenance: string } {
  return carriedForward
    ? { verdict: "pass", provenance: carriedForward.provenance }
    : { verdict: "skip", provenance: "" };
}

interface ReviewStagesParams extends ReducePrPipelineVerdictsParams, ReviewNotes {
  readonly specMode: string;
  readonly codeVerdictsByPartition: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly securityVerdictsByPartition: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly specResult: string;
  readonly effectiveIsSameRepo: boolean;
  readonly securitySensitive: boolean;
}

interface ReviewNotes {
  readonly failureReasons: string[];
  readonly holdReasons: string[];
  readonly degradedReasons: string[];
  readonly advisoryReasons: string[];
  readonly codeFindings: ReviewFindingRecord[];
  readonly securityFindings: ReviewFindingRecord[];
}

function sharedStageParams(params: ReviewStagesParams) {
  return {
    partitions: params.partitions,
    headSha: params.headSha,
    expectedCoverageMode: params.expectedCoverageMode,
    failureReasons: params.failureReasons,
    codexFallback: params.codexFallback,
    degradation: params.degradation,
    isSameRepo: params.effectiveIsSameRepo,
  };
}

function resolveSecurityStage(params: ReviewStagesParams): { verdict: string; provenance: string } {
  const initial = initialStageOutcome(params.securityCarriedForward);
  if (!params.runSecurityReview) return initial;
  const degradedReasons: string[] = [];
  const { verdict, provenance, stoppedAtLimit } = resolvePartitionedReviewStage({
    ...sharedStageParams(params),
    lane: "security-review",
    verdictsByPartition: params.securityVerdictsByPartition,
    degradedReasons,
    findingsOut: params.securityFindings,
  });
  if (stoppedAtLimit && params.securitySensitive) {
    params.holdReasons.push(SECURITY_HOLD_REASON);
    return { ...initial, verdict: "hold" };
  }
  params.degradedReasons.push(...degradedReasons);
  if (verdict === "escalate" && !hasBlockingFinding(params.securityFindings)) {
    const dependabot = isDependabotCarryForwardDisallowed(params.dependabotTier ?? "");
    if (isReleasedByOwner(params) && !dependabot) {
      params.holdReasons.push(
        "The new security review escalated. The earlier release covered only the previous hold. Ask the owner to review any warnings and decide whether to release this hold.",
      );
      return { verdict, provenance };
    }
    params.advisoryReasons.push(
      `security-review escalated without error/critical findings (${params.securityFindings.length} warning(s)); treating as advisory pass`,
    );
    return { verdict: "pass", provenance };
  }
  return { verdict, provenance };
}

function evaluateReviewStages(params: ReviewStagesParams) {
  let { verdict: codeVerdict, provenance: codeProvenance } = initialStageOutcome(
    params.codeCarriedForward,
  );
  let specStatus = "skip";
  let specProvenance = "";
  let verifyHold = false;
  let specBlocking = true;

  if (params.runCodeReview) {
    const resolved = resolvePartitionedReviewStage({
      ...sharedStageParams(params),
      lane: "code-review",
      verdictsByPartition: params.codeVerdictsByPartition,
      degradedReasons: params.degradedReasons,
      findingsOut: params.codeFindings,
    });
    codeVerdict = resolved.verdict;
    codeProvenance = resolved.provenance;
    if (codeVerdict === "changes-requested") {
      params.failureReasons.push(
        `code-review requested changes (${params.codeFindings.length} finding(s))`,
      );
    }
  }
  const { verdict: securityVerdict, provenance: securityProvenance } = resolveSecurityStage(params);
  if ((params.stage === "all" || params.stage === "spec-verify") && params.specEnabled) {
    const specReasons: string[] = [];
    const reducedSpec = reduceSpecVerifyStage({
      headSha: params.headSha,
      specSkip: params.specSkip,
      runSpecVerify: params.runSpecVerify,
      specResult: params.specResult,
      specArtifactData: params.specArtifactData ?? null,
      isSameRepo: params.effectiveIsSameRepo,
      degradation: params.degradation,
      failureReasons: specReasons,
      degradedReasons: params.degradedReasons,
    });
    specStatus = reducedSpec.specStatus;
    specProvenance = reducedSpec.specProvenance;
    const routed = routeSpecVerifyOutcome({
      specMode: params.specMode,
      specStatus,
      verifyHold: reducedSpec.verifyHold,
      specReasons,
      failureReasons: params.failureReasons,
      advisoryReasons: params.advisoryReasons,
    });
    specBlocking = routed.blocking;
    verifyHold = routed.verifyHold;
  }
  return {
    codeVerdict,
    codeProvenance,
    securityVerdict,
    securityProvenance,
    specStatus,
    specProvenance,
    verifyHold,
    specBlocking,
  };
}

function resolveStages(
  params: ReducePrPipelineVerdictsParams,
  notes: ReviewNotes,
  snapshot: ReturnType<typeof selectHeldReview>,
) {
  if (params.ctxResult !== "success")
    return failedContextStageState(params.ctxResult, notes.failureReasons);
  if (snapshot) return releasedStageState(snapshot, notes.codeFindings, notes.securityFindings);
  return evaluateReviewStages({
    ...params,
    ...notes,
    specMode: params.specMode ?? "",
    codeVerdictsByPartition: params.codeVerdictsByPartition ?? {},
    securityVerdictsByPartition: params.securityVerdictsByPartition ?? {},
    specEnabled: (params.heldReview === undefined || params.runSpecVerify) && params.specEnabled,
    specResult: params.specResult ?? "skipped",
    effectiveIsSameRepo: Boolean(params.degradation?.isSameRepo ?? params.isSameRepo),
    securitySensitive: params.securitySensitive ?? true,
  });
}

function reviewPolicy(
  params: ReducePrPipelineVerdictsParams,
  stageState: ReturnType<typeof resolveStages>,
  notes: ReviewNotes,
  snapshot: ReturnType<typeof selectHeldReview>,
) {
  const {
    headSha,
    ctxResult,
    runCodeReview,
    runSecurityReview,
    expectedCoverageMode,
    dependabotTier = "not-dependabot",
    dependabotCommitsVerified = false,
    codexFallback,
    semanticClassifierOutcome,
  } = params;
  const { holdReasons, advisoryReasons, codeFindings, securityFindings } = notes;
  const { codeVerdict, codeProvenance, securityVerdict, securityProvenance } = stageState;
  let verifyHold = stageState.verifyHold;
  const isDependabotAutoSkip =
    (dependabotTier === "auto-merge-candidate" || dependabotTier === "auto") &&
    !runCodeReview &&
    !runSecurityReview;
  if (expectedCoverageMode === "risk-prioritized" && !isDependabotAutoSkip) {
    verifyHold = true;
    holdReasons.push("risk-prioritized coverage mode inspected bulk files via stat/sampled hunks");
  }
  const codeFindingsCount =
    snapshot?.code_review.findings_count ??
    countLaneFindings("code-review", codeProvenance, codeFindings, codexFallback);
  const securityFindingsCount =
    securityVerdict === "hold"
      ? null
      : (snapshot?.security_review.findings_count ??
        countLaneFindings("security-review", securityProvenance, securityFindings, codexFallback));
  const securityReviewInfraFailed = securityVerdict === "fail" && securityFindings.length === 0;
  const resolvedPolicyDecision =
    params.policyDecision ??
    params.evaluatePolicy?.({
      securityVerdict,
      securityFindingsCount,
      securityReviewInfraFailed,
      codeVerdict,
      codeFindingsCount,
    });
  if (
    shouldRouteSemanticClassifier(resolvedPolicyDecision, semanticClassifierOutcome) &&
    routeSemanticClassifierOutcome({
      outcome: semanticClassifierOutcome,
      holdReasons,
      advisoryReasons,
    }).verifyHold
  ) {
    verifyHold = true;
  }
  const policyHold = evaluateMergeRiskHold({
    headSha,
    dependabotTier,
    dependabotCommitsVerified,
    isDependabotAutoSkip,
    ctxResult,
    codeVerdict,
    securityVerdict,
    codeFindingsCount,
    securityFindingsCount,
    mergeRiskEscalated: params.mergeRiskEscalated ?? false,
    mergeRiskEscalationReasons: params.mergeRiskEscalationReasons ?? [],
    holdReasons,
    semanticClassifierOutcome,
    semanticClearConfidenceThreshold: params.semanticClearConfidenceThreshold,
    changedPaths: params.changedPaths,
    advisoryReasons,
    ownerRelease: params.ownerRelease,
    policyDecision: resolvedPolicyDecision,
  });
  return {
    policyHold,
    verifyHold,
    codeFindingsCount,
    securityFindingsCount,
    resolvedPolicyDecision,
  };
}

function outcome(ctxResult: string, stages: ReturnType<typeof resolveStages>, verifyHold: boolean) {
  const { codeVerdict, securityVerdict, specStatus, specBlocking } = stages;
  const hasFail =
    ctxResult !== "success" ||
    codeVerdict === "changes-requested" ||
    codeVerdict === "fail" ||
    securityVerdict === "fail" ||
    (specStatus === "fail" && specBlocking);
  const hasHold = verifyHold || securityVerdict === "hold";
  return hasFail ? "fail" : hasHold ? "hold" : "pass";
}

export function reducePrPipelineVerdicts(
  params: ReducePrPipelineVerdictsParams,
): ReducedPipelineVerdicts {
  const { ctxResult, runSecurityReview, semanticClassifierOutcome } = params;
  const { dependabotTier = "", securitySkipReason = "" } = params;
  const notes: ReviewNotes = {
    failureReasons: [],
    holdReasons: [],
    degradedReasons: [],
    advisoryReasons: [],
    codeFindings: [],
    securityFindings: [],
  };
  const snapshot = selectHeldReview(params);
  const stageState = resolveStages(params, notes, snapshot);
  const lostReview = params.heldReview !== undefined && !snapshot;
  const {
    policyHold,
    verifyHold: stageHold,
    codeFindingsCount,
    securityFindingsCount,
    resolvedPolicyDecision,
  } = reviewPolicy(params, stageState, notes, snapshot);
  const { codeVerdict, codeProvenance, securityVerdict, securityProvenance } = stageState;
  const { specStatus, specProvenance, specBlocking } = stageState;
  const escalation = codeVerdict === "escalate" || securityVerdict === "escalate";
  const dependabot = isDependabotCarryForwardDisallowed(dependabotTier);
  if (lostReview) {
    notes.holdReasons.push(
      "The review or its release changed after planning. Remove the needs-human label to start a new review of this commit.",
    );
  }
  const mergeRiskHold = policyHold || lostReview || (escalation && !snapshot);
  const verifyHold = stageHold || mergeRiskHold;
  const pipelineOutcome = outcome(ctxResult, stageState, verifyHold);

  const judge =
    snapshot?.held?.judgeProvenance ??
    selectReducedJudgeProvenance({
      ...stageState,
      judgeProvenanceByStage: params.judgeProvenanceByStage,
    });
  return Object.freeze({
    codeVerdict,
    codeProvenance,
    securityVerdict,
    securityProvenance,
    securitySkipReason:
      snapshot?.security_review.skip_reason ?? (runSecurityReview ? "" : securitySkipReason),
    specStatus,
    specProvenance,
    specBlocking,
    verifyHold,
    mergeRiskHold,
    releaseBlocked: lostReview || stageHold || (dependabot && escalation),
    ownerReleased: isReleasedByOwner(params),
    pipelineOutcome,
    shouldSetFailed: pipelineOutcome !== "pass",
    failureReasons: Object.freeze(notes.failureReasons),
    holdReasons: Object.freeze(notes.holdReasons),
    degradedReasons: Object.freeze(notes.degradedReasons),
    advisoryReasons: Object.freeze(notes.advisoryReasons),
    codeFindingsCount,
    securityFindingsCount,
    findingsSummary: summarizeFindings(notes.securityFindings, notes.codeFindings),
    partitionsEvaluated: params.partitions.length,
    ...(semanticClassifierOutcome === undefined ? {} : { semanticClassifierOutcome }),
    ...(judge === undefined ? {} : { judgeProvenance: judge }),
    ...(resolvedPolicyDecision === undefined ? {} : { policyTier: resolvedPolicyDecision.tier }),
    ...(resolvedPolicyDecision?.digestMarkdown === undefined
      ? {}
      : { riskDigestMarkdown: resolvedPolicyDecision.digestMarkdown }),
  });
}
