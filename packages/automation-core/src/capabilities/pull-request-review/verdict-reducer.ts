import { CODEX_FALLBACK_PROVENANCE, codexReviewFoundNothing } from "./codex-fallback.ts";
import { summarizeFindings } from "./finding-summary.ts";
import { selectReducedJudgeProvenance } from "./judge-provenance.ts";
import { evaluateMergeRiskHold, isReleasedByOwner } from "./merge-risk-hold.ts";
import { normalizeReviewedPath, validatePartitionReviewOutput } from "./partition-verdict.ts";
import { evaluateReviewStages } from "./review-stage-verdicts.ts";
import { routeSemanticClassifierOutcome } from "./semantic-classifier-routing.ts";
import type {
  ReducedPipelineVerdicts,
  ReducePrPipelineVerdictsParams,
  ReviewFindingRecord,
} from "./verdict-types.ts";

export type * from "./verdict-types.ts";
export { normalizeReviewedPath, validatePartitionReviewOutput };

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

  const ownerReleased = isReleasedByOwner(params);
  const snapshot =
    ownerReleased &&
    params.heldReview?.held &&
    params.heldReview.head_sha === headSha &&
    !runCodeReview &&
    !runSecurityReview &&
    !params.runSpecVerify
      ? params.heldReview
      : null;
  const invalidReplay = params.heldReview !== undefined && !snapshot;
  const stageState =
    ctxResult === "success"
      ? evaluateReviewStages({
          ...params,
          heldReview: snapshot,
          specMode: params.specMode ?? "",
          codeVerdictsByPartition: params.codeVerdictsByPartition ?? {},
          securityVerdictsByPartition: params.securityVerdictsByPartition ?? {},
          specEnabled: (!invalidReplay || params.runSpecVerify) && params.specEnabled,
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
  const escalation = codeVerdict === "escalate" || securityVerdict === "escalate";
  const releaseBlocked = invalidReplay && !(escalation && runCodeReview && runSecurityReview);
  if (releaseBlocked) {
    holdReasons.push(
      "Cannot verify the held review and release. Push a new commit for a full review.",
    );
  }
  const mergeRiskHold = policyHold || releaseBlocked || (escalation && !snapshot);
  if (mergeRiskHold) {
    verifyHold = true;
  }

  const hasFail =
    ctxResult !== "success" ||
    codeVerdict === "changes-requested" ||
    codeVerdict === "fail" ||
    securityVerdict === "fail" ||
    (specStatus === "fail" && specBlocking);
  const hasHold = verifyHold || securityVerdict === "hold";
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

  const judge = snapshot?.held?.judgeProvenance ?? judgeProvenance;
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
    ...(releaseBlocked ? { releaseBlocked } : {}),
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
    ...(judge === undefined ? {} : { judgeProvenance: judge }),
    ...(resolvedPolicyDecision === undefined ? {} : { policyTier: resolvedPolicyDecision.tier }),
    ...(resolvedPolicyDecision?.digestMarkdown === undefined
      ? {}
      : { riskDigestMarkdown: resolvedPolicyDecision.digestMarkdown }),
  });
}
