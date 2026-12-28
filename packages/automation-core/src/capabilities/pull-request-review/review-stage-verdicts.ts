import { type ResolvedReviewStage, resolveStageWithCodexFallback } from "./degradation.ts";
import { reducePartitionLane } from "./partition-verdict.ts";
import { hasBlockingFinding, SECURITY_HOLD_REASON } from "./semantic-classifier-routing.ts";
import { reduceSpecVerifyStage } from "./spec-verify-degradation.ts";
import { routeSpecVerifyOutcome } from "./spec-verify-mode.ts";
import type {
  CoverageMode,
  IndexedPartitionContract,
  PartitionVerdictEntry,
  ReducePrPipelineVerdictsParams,
  ReviewFindingRecord,
} from "./verdict-types.ts";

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

export function evaluateReviewStages(params: ReviewStagesParams) {
  const state = params.heldReview;
  if (state?.held) {
    const { code_review: code, security_review: security } = state;
    params.codeFindings.push(...code.partitions.flatMap((part) => part.findings));
    params.securityFindings.push(...security.partitions.flatMap((part) => part.findings));
    return {
      codeVerdict: code.verdict,
      codeProvenance: code.provenance,
      securityVerdict: security.verdict,
      securityProvenance: security.provenance,
      specStatus: state.held.specStatus,
      specProvenance: state.held.specProvenance,
      verifyHold: false,
      specBlocking: true,
    };
  }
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
