/**
 * Pure fail-closed verdict reducer for `pull-request-review`.
 * Validates per-partition structured verdicts without transcript scraping and
 * never reports green when a review leg failed or exhausted.
 * Zero Node builtins, zero I/O.
 */

import {
  CODEX_FALLBACK_PROVENANCE,
  codexReviewFoundNothing,
} from "./codex-fallback.ts";
import {
  type ResolvedReviewStage,
  resolveStageWithCodexFallback,
} from "./degradation.ts";
import { summarizeFindings } from "./finding-summary.ts";
import { selectReducedJudgeProvenance } from "./judge-provenance.ts";
import {
  CODE_VERDICT_PRIORITY,
  normalizeReviewedPath,
  reducePartitionLane,
  SECURITY_VERDICT_PRIORITY,
  validatePartitionReviewOutput,
} from "./partition-verdict.ts";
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

const SECURITY_HOLD_REASON =
  "security-review held: this change counts as security-sensitive, the review stopped at a usage or credit limit, and Codex gave no clean security review of this commit or may have made a security finding on it. Re-run all jobs of this run once the limit has reset or credit is available.";

const BLOCKING_SECURITY_SEVERITIES = new Set(["error", "critical"]);

function hasBlockingSecurityFinding(
  findings: readonly ReviewFindingRecord[],
): boolean {
  return findings.some((finding) =>
    BLOCKING_SECURITY_SEVERITIES.has(
      String(finding?.severity ?? "")
        .trim()
        .toLowerCase(),
    ),
  );
}

export type * from "./verdict-types.ts";
export { normalizeReviewedPath, validatePartitionReviewOutput };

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
}): ResolvedReviewStage {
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

function initialStageOutcome(
  carriedForward?: ReducePrPipelineVerdictsParams["codeCarriedForward"],
): { verdict: string; provenance: string } {
  return carriedForward
    ? { verdict: "pass", provenance: carriedForward.provenance }
    : { verdict: "skip", provenance: "" };
}

function evaluateReviewStages(
  params: ReducePrPipelineVerdictsParams & {
    readonly specMode: string;
    readonly codeVerdictsByPartition: Readonly<
      Record<string, PartitionVerdictEntry | null>
    >;
    readonly securityVerdictsByPartition: Readonly<
      Record<string, PartitionVerdictEntry | null>
    >;
    readonly specResult: string;
    readonly effectiveIsSameRepo: boolean;
    readonly securitySensitive: boolean;
    readonly failureReasons: string[];
    readonly holdReasons: string[];
    readonly degradedReasons: string[];
    readonly advisoryReasons: string[];
    readonly codeFindings: ReviewFindingRecord[];
    readonly securityFindings: ReviewFindingRecord[];
  },
) {
  let { verdict: codeVerdict, provenance: codeProvenance } =
    initialStageOutcome(params.codeCarriedForward);
  let { verdict: securityVerdict, provenance: securityProvenance } =
    initialStageOutcome(params.securityCarriedForward);
  let specStatus = "skip";
  let specProvenance = "";
  let verifyHold = false;
  let specBlocking = true;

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
    const securityDegradedReasons: string[] = [];
    const resolved = resolvePartitionedReviewStage({
      lane: "security-review",
      partitions: params.partitions,
      verdictsByPartition: params.securityVerdictsByPartition,
      priorityTable: SECURITY_VERDICT_PRIORITY,
      headSha: params.headSha,
      expectedCoverageMode: params.expectedCoverageMode,
      failureReasons: params.failureReasons,
      degradedReasons: securityDegradedReasons,
      findingsOut: params.securityFindings,
      codexFallback: params.codexFallback,
      degradation: params.degradation,
      isSameRepo: params.effectiveIsSameRepo,
    });
    if (resolved.stoppedAtLimit && params.securitySensitive) {
      securityVerdict = "hold";
      params.holdReasons.push(SECURITY_HOLD_REASON);
    } else if (
      resolved.verdict === "escalate" &&
      !hasBlockingSecurityFinding(params.securityFindings)
    ) {
      securityVerdict = "pass";
      securityProvenance = resolved.provenance;
      params.advisoryReasons.push(
        `security-review escalated without error/critical findings (${params.securityFindings.length} warning(s)); treating as advisory pass`,
      );
      params.degradedReasons.push(...securityDegradedReasons);
    } else {
      securityVerdict = resolved.verdict;
      securityProvenance = resolved.provenance;
      params.degradedReasons.push(...securityDegradedReasons);
    }
  }
  if (
    (params.stage === "all" || params.stage === "spec-verify") &&
    params.specEnabled
  ) {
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
    (stageState.specStatus === "fail" && stageState.specBlocking);
  const hasHold =
    verifyHold ||
    stageState.codeVerdict === "escalate" ||
    stageState.securityVerdict === "escalate" ||
    stageState.securityVerdict === "hold";
  const pipelineOutcome = hasFail ? "fail" : hasHold ? "hold" : "pass";
  const findingsCount = (
    lane: "code-review" | "security-review",
    provenance: string,
    findings: readonly ReviewFindingRecord[],
  ) =>
    provenance === CODEX_FALLBACK_PROVENANCE &&
    !codexReviewFoundNothing(lane, codexFallback)
      ? null
      : findings.length;

  const judgeProvenance = selectReducedJudgeProvenance({
    codeVerdict: stageState.codeVerdict,
    codeProvenance: stageState.codeProvenance,
    securityVerdict: stageState.securityVerdict,
    securityProvenance: stageState.securityProvenance,
    specStatus: stageState.specStatus,
    specProvenance: stageState.specProvenance,
    judgeProvenanceByStage,
  });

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
    advisoryReasons: Object.freeze(advisoryReasons),
    codeFindingsCount: findingsCount(
      "code-review",
      stageState.codeProvenance,
      codeFindings,
    ),
    securityFindingsCount:
      stageState.securityVerdict === "hold"
        ? null
        : findingsCount(
            "security-review",
            stageState.securityProvenance,
            securityFindings,
          ),
    findingsSummary: summarizeFindings(securityFindings, codeFindings),
    partitionsEvaluated: partitions.length,
    ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
  });
}
