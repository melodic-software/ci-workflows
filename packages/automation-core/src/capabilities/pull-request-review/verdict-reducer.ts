import { summarizeCodexAdvisory } from "./codex-advisory.ts";
import {
  type ResolvedReviewStage,
  resolveStageWithCodexFallback,
  waitingStage,
} from "./degradation.ts";
import { summarizeFindings } from "./finding-summary.ts";
import { isDependabotCarryForwardDisallowed } from "./incremental-review.ts";
import { selectReducedJudgeProvenance } from "./judge-provenance.ts";
import { isReleasedByOwner } from "./owner-release-match.ts";
import {
  normalizeReviewedPath,
  reducePartitionLane,
  validatePartitionReviewOutput,
} from "./partition-verdict.ts";
import {
  computePipelineOutcome,
  countLaneFindings,
  failedContextStageState,
  recordEscalation,
  recordLostHeldReview,
  refuseHeldReview,
  releasedStageState,
  resolveSecuritySkipReason,
  selectHeldReview,
} from "./review-stage-verdicts.ts";
import { type RefusedStage, recordRefusal, summarizeWait, WAITING_VERDICT } from "./review-wait.ts";
import {
  hasBlockingFinding,
  routeSemanticClassifierOutcome,
  SECURITY_REVIEW_OFF_REASON,
  SECURITY_WAIT_REASON,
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
  readonly refusedStages: RefusedStage[];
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

function isDependabotAutoSkip(params: ReducePrPipelineVerdictsParams): boolean {
  const { dependabotTier, runCodeReview, runSecurityReview } = params;
  return (
    (dependabotTier === "auto-merge-candidate" || dependabotTier === "auto") &&
    !runCodeReview &&
    !runSecurityReview
  );
}

function recordUnseenProtectedFile(
  params: ReducePrPipelineVerdictsParams,
  holdReasons: string[],
): boolean {
  const { ctxResult, unseenProtectedFileReason: reason } = params;
  if (!reason || ctxResult !== "success") return false;
  if (isDependabotAutoSkip(params) || isReleasedByOwner(params)) return false;
  holdReasons.push(reason);
  return true;
}

function lacksPlannedSecurityReview(params: ReviewStagesParams): boolean {
  return (
    params.securitySensitive &&
    params.stage === "all" &&
    !params.securityCarriedForward &&
    !params.securitySkipReason &&
    params.heldReview === undefined &&
    !isDependabotAutoSkip(params)
  );
}

function resolveSecurityStage(params: ReviewStagesParams): ResolvedReviewStage {
  const initial = initialStageOutcome(params.securityCarriedForward);
  if (!params.runSecurityReview) {
    if (!lacksPlannedSecurityReview(params)) return initial;
    params.holdReasons.push(SECURITY_REVIEW_OFF_REASON);
    return { ...initial, verdict: "hold" };
  }
  const degradedReasons: string[] = [];
  const { verdict, provenance, switchedOff, ...refused } = resolvePartitionedReviewStage({
    ...sharedStageParams(params),
    lane: "security-review",
    verdictsByPartition: params.securityVerdictsByPartition,
    degradedReasons,
    findingsOut: params.securityFindings,
  });
  if (params.securitySensitive && switchedOff) {
    params.holdReasons.push(SECURITY_REVIEW_OFF_REASON);
    return { ...initial, verdict: "hold" };
  }
  params.degradedReasons.push(...degradedReasons);
  const refusal =
    refused.refusal ?? (params.securitySensitive ? refused.refusalCoveredByCodex : undefined);
  if (refusal && verdict === "pass") {
    params.degradedReasons.push(SECURITY_WAIT_REASON);
    return waitingStage(refusal);
  }
  if (verdict === "escalate" && !hasBlockingFinding(params.securityFindings)) {
    if (refusal) return waitingStage(refusal);
    params.advisoryReasons.push(
      `security-review escalated without error/critical findings (${params.securityFindings.length} warning(s)); treating as advisory pass`,
    );
    return { verdict: "pass", provenance };
  }
  return { verdict, provenance, refusal };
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
    recordRefusal(params.refusedStages, "code-review", resolved);
    if (codeVerdict === "changes-requested") {
      params.failureReasons.push(
        `code-review requested changes (${params.codeFindings.length} finding(s))`,
      );
    }
  }
  const security = resolveSecurityStage(params);
  const { verdict: securityVerdict, provenance: securityProvenance } = security;
  recordRefusal(params.refusedStages, "security-review", security);
  if ((params.stage === "all" || params.stage === "spec-verify") && params.specEnabled) {
    const specReasons: string[] = [];
    const specDegradedReasons: string[] = [];
    const reducedSpec = reduceSpecVerifyStage({
      headSha: params.headSha,
      specSkip: params.specSkip,
      runSpecVerify: params.runSpecVerify,
      specResult: params.specResult,
      specArtifactData: params.specArtifactData ?? null,
      isSameRepo: params.effectiveIsSameRepo,
      degradation: params.degradation,
      failureReasons: specReasons,
      degradedReasons: specDegradedReasons,
    });
    specProvenance = reducedSpec.specProvenance;
    const routed = routeSpecVerifyOutcome({
      specMode: params.specMode,
      specStatus: reducedSpec.specStatus,
      verifyHold: reducedSpec.verifyHold,
      specReasons,
      specDegradedReasons,
      failureReasons: params.failureReasons,
      degradedReasons: params.degradedReasons,
      advisoryReasons: params.advisoryReasons,
    });
    specStatus = routed.specStatus;
    specBlocking = routed.blocking;
    recordRefusal(params.refusedStages, "spec-verify", { ...reducedSpec, verdict: specStatus });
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
  const { expectedCoverageMode, codexFallback } = params;
  const { holdReasons, codeFindings, securityFindings } = notes;
  const { codeProvenance, securityVerdict, securityProvenance } = stageState;
  let verifyHold = stageState.verifyHold;
  if (expectedCoverageMode === "risk-prioritized" && !isDependabotAutoSkip(params)) {
    verifyHold = true;
    holdReasons.push("risk-prioritized coverage mode inspected bulk files via stat/sampled hunks");
  }
  const codeFindingsCount =
    snapshot?.code_review.findings_count ??
    countLaneFindings("code-review", codeProvenance, codeFindings, codexFallback);
  const securityFindingsCount =
    securityVerdict === "hold" ||
    (securityVerdict === WAITING_VERDICT && securityFindings.length === 0)
      ? null
      : (snapshot?.security_review.findings_count ??
        countLaneFindings("security-review", securityProvenance, securityFindings, codexFallback));
  const securityReviewInfraFailed = securityVerdict === "fail" && securityFindings.length === 0;
  return { verifyHold, codeFindingsCount, securityFindingsCount, securityReviewInfraFailed };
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
    refusedStages: [],
    codeFindings: [],
    securityFindings: [],
  };
  const snapshot = selectHeldReview(params);
  const stageState = resolveStages(params, notes, snapshot);
  const refusal = refuseHeldReview(params);
  const lostReview = refusal !== "";
  const {
    verifyHold: stageHold,
    codeFindingsCount,
    securityFindingsCount,
    securityReviewInfraFailed,
  } = reviewPolicy(params, stageState, notes, snapshot);
  const { codeVerdict, codeProvenance, securityVerdict, securityProvenance } = stageState;
  const { specStatus, specProvenance, specBlocking } = stageState;
  const escalatedLanes = [
    ...(codeVerdict === "escalate" ? ["code-review"] : []),
    ...(securityVerdict === "escalate" ? ["security-review"] : []),
  ];
  const escalation = escalatedLanes.length > 0;
  const dependabot = isDependabotCarryForwardDisallowed(dependabotTier);
  recordLostHeldReview(refusal, notes.holdReasons, params.asksForApproval);
  if (!snapshot) recordEscalation(escalatedLanes, notes.holdReasons);
  const { holds: classifierHolds } = routeSemanticClassifierOutcome({
    ...notes,
    outcome: semanticClassifierOutcome,
    released: isReleasedByOwner(params),
  });
  const waiting = summarizeWait(notes.refusedStages, securityVerdict, params.securitySensitive);
  const unseenHolds = recordUnseenProtectedFile(params, notes.holdReasons);
  const mergeRiskHold = lostReview || (escalation && !snapshot) || classifierHolds || unseenHolds;
  const verifyHold = stageHold || mergeRiskHold;
  const pipelineOutcome = computePipelineOutcome(ctxResult, stageState, verifyHold, waiting);
  const codexAdvisory = summarizeCodexAdvisory(params, stageState, securityReviewInfraFailed);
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
    securitySkipReason: resolveSecuritySkipReason(snapshot, runSecurityReview, securitySkipReason),
    specStatus,
    specProvenance,
    specBlocking,
    verifyHold,
    mergeRiskHold,
    releaseBlocked: lostReview || stageHold || waiting !== undefined || (dependabot && escalation),
    ownerReleased: isReleasedByOwner(params),
    releasedByLabelRemoval:
      isReleasedByOwner(params) && params.ownerRelease?.source === "owner-label-removal",
    pipelineOutcome,
    ...(waiting && { waiting }),
    shouldSetFailed: pipelineOutcome === "fail" || pipelineOutcome === "hold",
    failureReasons: Object.freeze(notes.failureReasons),
    holdReasons: Object.freeze(notes.holdReasons),
    degradedReasons: Object.freeze(notes.degradedReasons),
    advisoryReasons: Object.freeze(notes.advisoryReasons),
    ...(codexAdvisory && { codexAdvisory }),
    codeFindingsCount,
    securityFindingsCount,
    findingsSummary: summarizeFindings(notes.securityFindings, notes.codeFindings),
    partitionsEvaluated: params.partitions.length,
    ...(semanticClassifierOutcome === undefined ? {} : { semanticClassifierOutcome }),
    ...(judge === undefined ? {} : { judgeProvenance: judge }),
  });
}
