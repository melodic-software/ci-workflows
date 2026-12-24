import { CODEX_FALLBACK_PROVENANCE, codexReviewFoundNothing } from "./codex-fallback.ts";
import { type ResolvedReviewStage, resolveStageWithCodexFallback } from "./degradation.ts";
import { summarizeFindings } from "./finding-summary.ts";
import { selectReducedJudgeProvenance } from "./judge-provenance.ts";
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

function isCleanDependabotPass(params: {
  readonly dependabotTier: string;
  readonly isDependabotAutoSkip: boolean;
  readonly ctxResult: string;
  readonly codeVerdict: string;
  readonly securityVerdict: string;
  readonly codeFindingsCount: number;
  readonly securityFindingsCount: number;
}): boolean {
  if (params.dependabotTier === "" || params.dependabotTier === "not-dependabot") return false;
  if (params.isDependabotAutoSkip) return true;
  return (
    params.ctxResult === "success" &&
    params.codeVerdict === "pass" &&
    params.securityVerdict === "pass" &&
    params.codeFindingsCount === 0 &&
    params.securityFindingsCount === 0
  );
}

function applyMergeRiskEscalationHold(
  mergeRiskEscalated: boolean,
  dependabotExempt: boolean,
  mergeRiskEscalationReasons: readonly string[],
  holdReasons: string[],
): boolean {
  if (!mergeRiskEscalated || dependabotExempt) return false;
  holdReasons.push(
    mergeRiskEscalationReasons.length > 0
      ? `merge-risk escalated: ${mergeRiskEscalationReasons.join("; ")}`
      : "merge-risk escalated: pull request matched hold floor or escalateOn policy; human review required",
  );
  return true;
}

export function reducePrPipelineVerdicts({
  headSha,
  ctxResult,
  stage,
  runCodeReview,
  runSecurityReview,
  runSpecVerify,
  specEnabled,
  specSkip,
  specMode = "",
  securitySkipReason = "",
  securitySensitive = true,
  partitions,
  expectedCoverageMode,
  codeVerdictsByPartition = {},
  securityVerdictsByPartition = {},
  specResult = "skipped",
  specArtifactData = null,
  dependabotTier = "not-dependabot",
  codexFallback,
  isSameRepo = false,
  degradation,
  judgeProvenanceByStage,
  codeCarriedForward,
  securityCarriedForward,
  semanticClassifierOutcome,
  mergeRiskEscalated = false,
  mergeRiskEscalationReasons = [],
}: ReducePrPipelineVerdictsParams): ReducedPipelineVerdicts {
  const failureReasons: string[] = [];
  const holdReasons: string[] = [];
  const degradedReasons: string[] = [];
  const advisoryReasons: string[] = [];
  const codeFindings: ReviewFindingRecord[] = [];
  const securityFindings: ReviewFindingRecord[] = [];
  const effectiveIsSameRepo = Boolean(degradation?.isSameRepo ?? isSameRepo);

  const stageState =
    ctxResult === "success"
      ? evaluateReviewStages({
          ctxResult,
          headSha,
          stage,
          runCodeReview,
          runSecurityReview,
          runSpecVerify,
          specEnabled,
          specSkip,
          specMode,
          partitions,
          expectedCoverageMode,
          codeVerdictsByPartition,
          securityVerdictsByPartition,
          specResult,
          specArtifactData,
          codexFallback,
          degradation,
          effectiveIsSameRepo,
          securitySensitive,
          failureReasons,
          holdReasons,
          degradedReasons,
          advisoryReasons,
          codeFindings,
          securityFindings,
          codeCarriedForward,
          securityCarriedForward,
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
  if (
    routeSemanticClassifierOutcome({
      outcome: semanticClassifierOutcome,
      holdReasons,
      advisoryReasons,
    }).verifyHold
  ) {
    verifyHold = true;
  }
  const dependabotMergeRiskExempt = isCleanDependabotPass({
    dependabotTier,
    isDependabotAutoSkip,
    ctxResult,
    codeVerdict,
    securityVerdict,
    codeFindingsCount: codeFindings.length,
    securityFindingsCount: securityFindings.length,
  });
  const mergeRiskHold = applyMergeRiskEscalationHold(
    mergeRiskEscalated,
    dependabotMergeRiskExempt,
    mergeRiskEscalationReasons,
    holdReasons,
  );
  if (mergeRiskHold) {
    verifyHold = true;
  }

  const hasFail =
    ctxResult !== "success" ||
    codeVerdict === "changes-requested" ||
    codeVerdict === "fail" ||
    securityVerdict === "fail" ||
    (specStatus === "fail" && specBlocking);
  const hasHold =
    verifyHold ||
    codeVerdict === "escalate" ||
    securityVerdict === "escalate" ||
    securityVerdict === "hold";
  const pipelineOutcome = hasFail ? "fail" : hasHold ? "hold" : "pass";
  const findingsCount = (
    lane: "code-review" | "security-review",
    provenance: string,
    findings: readonly ReviewFindingRecord[],
  ) =>
    provenance === CODEX_FALLBACK_PROVENANCE && !codexReviewFoundNothing(lane, codexFallback)
      ? null
      : findings.length;

  const judgeProvenance = selectReducedJudgeProvenance({
    codeVerdict,
    codeProvenance,
    securityVerdict,
    securityProvenance,
    specStatus,
    specProvenance,
    judgeProvenanceByStage,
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
    pipelineOutcome,
    shouldSetFailed: pipelineOutcome !== "pass",
    failureReasons: Object.freeze(failureReasons),
    holdReasons: Object.freeze(holdReasons),
    degradedReasons: Object.freeze(degradedReasons),
    advisoryReasons: Object.freeze(advisoryReasons),
    codeFindingsCount: findingsCount("code-review", codeProvenance, codeFindings),
    securityFindingsCount:
      securityVerdict === "hold"
        ? null
        : findingsCount("security-review", securityProvenance, securityFindings),
    findingsSummary: summarizeFindings(securityFindings, codeFindings),
    partitionsEvaluated: partitions.length,
    ...(semanticClassifierOutcome === undefined ? {} : { semanticClassifierOutcome }),
    ...(judgeProvenance === undefined ? {} : { judgeProvenance }),
  });
}
