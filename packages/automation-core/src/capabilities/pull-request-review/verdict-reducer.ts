/**
 * Pure fail-closed verdict reducer for `pull-request-review`.
 * Validates per-partition structured verdicts without transcript scraping and
 * never reports green when a review leg failed or exhausted.
 * Zero Node builtins, zero I/O.
 */

import { resolveStageWithCodexFallback } from "./degradation.ts";
import {
  CODE_VERDICT_PRIORITY,
  normalizeReviewedPath,
  reducePartitionLane,
  SECURITY_VERDICT_PRIORITY,
  validatePartitionReviewOutput,
} from "./partition-verdict.ts";
import { reduceSpecVerifyStage } from "./spec-verify-degradation.ts";
import type {
  CoverageMode,
  IndexedPartitionContract,
  PartitionVerdictEntry,
  ReducedFindingSummary,
  ReducedPipelineVerdicts,
  ReducePrPipelineVerdictsParams,
  ReviewFindingRecord,
} from "./verdict-types.ts";

export type * from "./verdict-types.ts";
export { normalizeReviewedPath, validatePartitionReviewOutput };

function summarizeFinding(
  lane: "security" | "code",
  finding: ReviewFindingRecord | null | undefined,
): ReducedFindingSummary {
  return Object.freeze({
    lane,
    severity: String(finding?.severity ?? "info"),
    path: String(finding?.path ?? ""),
    line:
      typeof finding?.line === "number" && Number.isFinite(finding.line)
        ? finding.line
        : 0,
    message: String(finding?.message ?? "").slice(0, 280),
    action: String(finding?.remediation ?? finding?.suggestion ?? "").slice(
      0,
      200,
    ),
  });
}

function resolvePartitionedReviewStage(params: {
  readonly lane: "code-review" | "security-review";
  readonly partitions: readonly IndexedPartitionContract[];
  readonly verdictsByPartition: Readonly<
    Record<string, PartitionVerdictEntry | null>
  >;
  readonly priorityTable: Readonly<Record<string, number>>;
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
  readonly failureReasons: string[];
  readonly degradedReasons: string[];
  readonly findingsOut: ReviewFindingRecord[];
  readonly codexFallback?: ReducePrPipelineVerdictsParams["codexFallback"];
  readonly degradation?: ReducePrPipelineVerdictsParams["degradation"];
  readonly isSameRepo: boolean;
}): { readonly verdict: string; readonly provenance: string } {
  const laneFailureReasons: string[] = [];
  const laneRes = reducePartitionLane({
    lane: params.lane,
    partitions: params.partitions,
    verdictsByPartition: params.verdictsByPartition,
    priorityTable: params.priorityTable,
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

function compareFindingSummaries(
  a: ReducedFindingSummary,
  b: ReducedFindingSummary,
): number {
  const sevRank: Record<string, number> = { error: 0, warning: 1, info: 2 };
  const sDiff = (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3);
  if (sDiff !== 0) return sDiff;
  if (a.lane !== b.lane) return a.lane === "security" ? -1 : 1;
  const pDiff = a.path.localeCompare(b.path);
  return pDiff === 0 ? a.line - b.line : pDiff;
}

function evaluateReviewStages(params: {
  readonly headSha: string;
  readonly stage: string;
  readonly runCodeReview: boolean;
  readonly runSecurityReview: boolean;
  readonly runSpecVerify: boolean;
  readonly specEnabled: boolean;
  readonly specSkip: boolean;
  readonly partitions: readonly IndexedPartitionContract[];
  readonly expectedCoverageMode: CoverageMode;
  readonly codeVerdictsByPartition: Readonly<
    Record<string, PartitionVerdictEntry | null>
  >;
  readonly securityVerdictsByPartition: Readonly<
    Record<string, PartitionVerdictEntry | null>
  >;
  readonly specResult: string;
  readonly specArtifactData: ReducePrPipelineVerdictsParams["specArtifactData"];
  readonly codexFallback: ReducePrPipelineVerdictsParams["codexFallback"];
  readonly degradation: ReducePrPipelineVerdictsParams["degradation"];
  readonly effectiveIsSameRepo: boolean;
  readonly failureReasons: string[];
  readonly degradedReasons: string[];
  readonly codeFindings: ReviewFindingRecord[];
  readonly securityFindings: ReviewFindingRecord[];
}) {
  let codeVerdict = "skip";
  let codeProvenance = "";
  let securityVerdict = "skip";
  let securityProvenance = "";
  let specStatus = "skip";
  let specProvenance = "";
  let verifyHold = false;

  if (params.runCodeReview) {
    const resolved = resolvePartitionedReviewStage({
      lane: "code-review",
      partitions: params.partitions,
      verdictsByPartition: params.codeVerdictsByPartition,
      priorityTable: CODE_VERDICT_PRIORITY,
      headSha: params.headSha,
      expectedCoverageMode: params.expectedCoverageMode,
      failureReasons: params.failureReasons,
      degradedReasons: params.degradedReasons,
      findingsOut: params.codeFindings,
      codexFallback: params.codexFallback,
      degradation: params.degradation,
      isSameRepo: params.effectiveIsSameRepo,
    });
    codeVerdict = resolved.verdict;
    codeProvenance = resolved.provenance;
    if (codeVerdict === "changes-requested") {
      params.failureReasons.push(
        `code-review requested changes (${params.codeFindings.length} finding(s))`,
      );
    }
  }
  if (params.runSecurityReview) {
    const resolved = resolvePartitionedReviewStage({
      lane: "security-review",
      partitions: params.partitions,
      verdictsByPartition: params.securityVerdictsByPartition,
      priorityTable: SECURITY_VERDICT_PRIORITY,
      headSha: params.headSha,
      expectedCoverageMode: params.expectedCoverageMode,
      failureReasons: params.failureReasons,
      degradedReasons: params.degradedReasons,
      findingsOut: params.securityFindings,
      codexFallback: params.codexFallback,
      degradation: params.degradation,
      isSameRepo: params.effectiveIsSameRepo,
    });
    securityVerdict = resolved.verdict;
    securityProvenance = resolved.provenance;
  }
  if (
    (params.stage === "all" || params.stage === "spec-verify") &&
    params.specEnabled
  ) {
    const reducedSpec = reduceSpecVerifyStage({
      headSha: params.headSha,
      specSkip: params.specSkip,
      runSpecVerify: params.runSpecVerify,
      specResult: params.specResult,
      specArtifactData: params.specArtifactData ?? null,
      isSameRepo: params.effectiveIsSameRepo,
      degradation: params.degradation,
      failureReasons: params.failureReasons,
      degradedReasons: params.degradedReasons,
    });
    specStatus = reducedSpec.specStatus;
    specProvenance = reducedSpec.specProvenance;
    verifyHold = reducedSpec.verifyHold;
  }
  return {
    codeVerdict,
    codeProvenance,
    securityVerdict,
    securityProvenance,
    specStatus,
    specProvenance,
    verifyHold,
  };
}

/** Reduce all partition and stage outputs into a fail-closed pipeline verdict. */
export function reducePrPipelineVerdicts({
  headSha,
  ctxResult,
  stage,
  runCodeReview,
  runSecurityReview,
  runSpecVerify,
  specEnabled,
  specSkip,
  securitySkipReason = "",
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
}: ReducePrPipelineVerdictsParams): ReducedPipelineVerdicts {
  const failureReasons: string[] = [];
  const holdReasons: string[] = [];
  const degradedReasons: string[] = [];
  const codeFindings: ReviewFindingRecord[] = [];
  const securityFindings: ReviewFindingRecord[] = [];
  const effectiveIsSameRepo = Boolean(degradation?.isSameRepo ?? isSameRepo);

  const stageState =
    ctxResult === "success"
      ? evaluateReviewStages({
          headSha,
          stage,
          runCodeReview,
          runSecurityReview,
          runSpecVerify,
          specEnabled,
          specSkip,
          partitions,
          expectedCoverageMode,
          codeVerdictsByPartition,
          securityVerdictsByPartition,
          specResult,
          specArtifactData,
          codexFallback,
          degradation,
          effectiveIsSameRepo,
          failureReasons,
          degradedReasons,
          codeFindings,
          securityFindings,
        })
      : (() => {
          failureReasons.push(`resolve-pr-context ended with '${ctxResult}'`);
          return {
            codeVerdict: "skip",
            codeProvenance: "",
            securityVerdict: "skip",
            securityProvenance: "",
            specStatus: "hold",
            specProvenance: "",
            verifyHold: true,
          };
        })();

  let verifyHold = stageState.verifyHold;
  const isDependabotAutoSkip =
    (dependabotTier === "auto-merge-candidate" || dependabotTier === "auto") &&
    !runCodeReview &&
    !runSecurityReview;
  if (expectedCoverageMode === "risk-prioritized" && !isDependabotAutoSkip) {
    verifyHold = true;
    holdReasons.push(
      "risk-prioritized coverage mode inspected bulk files via stat/sampled hunks",
    );
  }

  const hasFail =
    ctxResult !== "success" ||
    stageState.codeVerdict === "changes-requested" ||
    stageState.codeVerdict === "fail" ||
    stageState.securityVerdict === "fail" ||
    stageState.specStatus === "fail";
  const hasHold =
    verifyHold ||
    stageState.codeVerdict === "escalate" ||
    stageState.securityVerdict === "escalate";
  const pipelineOutcome = hasFail ? "fail" : hasHold ? "hold" : "pass";

  const findingsSummary = [
    ...securityFindings.map((f) => summarizeFinding("security", f)),
    ...codeFindings.map((f) => summarizeFinding("code", f)),
  ]
    .sort(compareFindingSummaries)
    .slice(0, 50);

  return Object.freeze({
    codeVerdict: stageState.codeVerdict,
    codeProvenance: stageState.codeProvenance,
    securityVerdict: stageState.securityVerdict,
    securityProvenance: stageState.securityProvenance,
    securitySkipReason:
      !runSecurityReview && securitySkipReason ? securitySkipReason : "",
    specStatus: stageState.specStatus,
    specProvenance: stageState.specProvenance,
    verifyHold,
    pipelineOutcome,
    shouldSetFailed: pipelineOutcome === "fail" || pipelineOutcome === "hold",
    failureReasons: Object.freeze(failureReasons),
    holdReasons: Object.freeze(holdReasons),
    degradedReasons: Object.freeze(degradedReasons),
    codeFindingsCount: codeFindings.length,
    securityFindingsCount: securityFindings.length,
    findingsSummary: Object.freeze(findingsSummary),
    partitionsEvaluated: partitions.length,
  });
}
