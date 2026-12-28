import { CODEX_FALLBACK_PROVENANCE, codexReviewFoundNothing } from "./codex-fallback.ts";
import { type ResolvedReviewStage, resolveStageWithCodexFallback } from "./degradation.ts";
import { summarizeFindings } from "./finding-summary.ts";
import { selectReducedJudgeProvenance } from "./judge-provenance.ts";
import { evaluateMergeRiskHold, isReleasedByOwner } from "./merge-risk-hold.ts";
import {
  normalizeReviewedPath,
  reducePartitionLane,
  validatePartitionReviewOutput,
} from "./partition-verdict.ts";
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

interface ReviewStagesParams extends ReducePrPipelineVerdictsParams {
  readonly specMode: string;
  readonly codeVerdictsByPartition: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly securityVerdictsByPartition: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly specResult: string;
  readonly effectiveIsSameRepo: boolean;
  readonly securitySensitive: boolean;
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

function failedContextStageState(ctxResult: string, failureReasons: string[]) {
  failureReasons.push(`resolve-pr-context ended with '${ctxResult}'`);
  return {
    codeVerdict: "skip",
    codeProvenance: "",
    securityVerdict: "skip",
    securityProvenance: "",
    specStatus: "hold",
    specProvenance: "",
    verifyHold: true,
    specBlocking: true,
  };
}

function shouldRouteSemanticClassifier(
  resolvedPolicyDecision: ReducePrPipelineVerdictsParams["policyDecision"],
  semanticClassifierOutcome: ReducePrPipelineVerdictsParams["semanticClassifierOutcome"],
): boolean {
  return resolvedPolicyDecision === undefined || semanticClassifierOutcome?.status !== "hold";
}

function countLaneFindings(
  lane: "code-review" | "security-review",
  provenance: string,
  findings: readonly ReviewFindingRecord[],
  codexFallback: ReducePrPipelineVerdictsParams["codexFallback"],
): number | null {
  return provenance === CODEX_FALLBACK_PROVENANCE && !codexReviewFoundNothing(lane, codexFallback)
    ? null
    : findings.length;
}

export function reducePrPipelineVerdicts(
  params: ReducePrPipelineVerdictsParams,
): ReducedPipelineVerdicts {
  const {
    headSha,
    ctxResult,
    runCodeReview,
    runSecurityReview,
    securitySkipReason = "",
    partitions,
    expectedCoverageMode,
    dependabotTier = "not-dependabot",
    dependabotCommitsVerified = false,
    codexFallback,
    semanticClassifierOutcome,
  } = params;
  const failureReasons: string[] = [];
  const holdReasons: string[] = [];
  const degradedReasons: string[] = [];
  const advisoryReasons: string[] = [];
  const codeFindings: ReviewFindingRecord[] = [];
  const securityFindings: ReviewFindingRecord[] = [];
  const effectiveIsSameRepo = Boolean(params.degradation?.isSameRepo ?? params.isSameRepo);

  const stageState =
    ctxResult === "success"
      ? evaluateReviewStages({
          ...params,
          specMode: params.specMode ?? "",
          codeVerdictsByPartition: params.codeVerdictsByPartition ?? {},
          securityVerdictsByPartition: params.securityVerdictsByPartition ?? {},
          specResult: params.specResult ?? "skipped",
          specArtifactData: params.specArtifactData ?? null,
          effectiveIsSameRepo,
          securitySensitive: params.securitySensitive ?? true,
          failureReasons,
          holdReasons,
          degradedReasons,
          advisoryReasons,
          codeFindings,
          securityFindings,
        })
      : failedContextStageState(ctxResult, failureReasons);

  const {
    codeVerdict,
    codeProvenance,
    securityVerdict,
    securityProvenance,
    specStatus,
    specProvenance,
    specBlocking,
  } = stageState;
  let verifyHold = stageState.verifyHold;
  const isDependabotAutoSkip =
    (dependabotTier === "auto-merge-candidate" || dependabotTier === "auto") &&
    !runCodeReview &&
    !runSecurityReview;
  if (expectedCoverageMode === "risk-prioritized" && !isDependabotAutoSkip) {
    verifyHold = true;
    holdReasons.push("risk-prioritized coverage mode inspected bulk files via stat/sampled hunks");
  }
  const codeFindingsCount = countLaneFindings(
    "code-review",
    codeProvenance,
    codeFindings,
    codexFallback,
  );
  const securityFindingsCount =
    securityVerdict === "hold"
      ? null
      : countLaneFindings("security-review", securityProvenance, securityFindings, codexFallback);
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
  const mergeRiskHold = evaluateMergeRiskHold({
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
  if (mergeRiskHold) {
    verifyHold = true;
  }

  const hasFail =
    ctxResult !== "success" ||
    codeVerdict === "changes-requested" ||
    codeVerdict === "fail" ||
    securityVerdict === "fail" ||
    (specStatus === "fail" && specBlocking);
  const ownerReleased = isReleasedByOwner(params);
  const asksForPerson = codeVerdict === "escalate" || securityVerdict === "escalate";
  const hasHold = verifyHold || (asksForPerson && !ownerReleased) || securityVerdict === "hold";
  const pipelineOutcome = hasFail ? "fail" : hasHold ? "hold" : "pass";

  const judgeProvenance = selectReducedJudgeProvenance({
    codeVerdict,
    codeProvenance,
    securityVerdict,
    securityProvenance,
    specStatus,
    specProvenance,
    judgeProvenanceByStage: params.judgeProvenanceByStage,
  });

  return Object.freeze({
    codeVerdict,
    codeProvenance,
    securityVerdict,
    securityProvenance,
    securitySkipReason: !runSecurityReview && securitySkipReason ? securitySkipReason : "",
    specStatus,
    specProvenance,
    verifyHold,
    mergeRiskHold,
    ownerReleased,
    pipelineOutcome,
    shouldSetFailed: pipelineOutcome !== "pass",
    failureReasons: Object.freeze(failureReasons),
    holdReasons: Object.freeze(holdReasons),
    degradedReasons: Object.freeze(degradedReasons),
    advisoryReasons: Object.freeze(advisoryReasons),
    codeFindingsCount,
    securityFindingsCount,
    findingsSummary: summarizeFindings(securityFindings, codeFindings),
    partitionsEvaluated: partitions.length,
    ...(semanticClassifierOutcome === undefined ? {} : { semanticClassifierOutcome }),
    ...(judgeProvenance === undefined ? {} : { judgeProvenance }),
    ...(resolvedPolicyDecision === undefined ? {} : { policyTier: resolvedPolicyDecision.tier }),
    ...(resolvedPolicyDecision?.digestMarkdown === undefined
      ? {}
      : { riskDigestMarkdown: resolvedPolicyDecision.digestMarkdown }),
  });
}
