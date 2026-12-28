import { compareCodeUnits } from "#shared/kernel/index.ts";

import {
  BASE_BRANCH_REVIEW_EVENTS,
  type EvaluateSecurityCarryForwardParams,
  type IncrementalCodePartitionPlan,
  type IncrementalCodeReviewPlan,
  type PlanIncrementalCodeReviewParams,
  type ReviewStatePartition,
  type ReviewStatePayload,
  type SecurityCarryForwardDecision,
} from "./incremental-review-types.ts";
import {
  buildReviewNonPassStateArtifactName,
  buildReviewStateArtifactName,
  classifyReviewRunOrigin,
  extractShaFromDisplayTitle,
  filterWorkflowRunCandidates,
  formatCarriedForwardProvenance,
  isBaseBranchReviewEvent,
  isPriorReviewRunCandidate,
  needsResolveContextCheck,
  POLICY_DIGEST_MISMATCH,
  RISK_TIER_RANK,
  validatePriorReviewState,
  verifyPriorReviewRun,
} from "./incremental-review-verify.ts";
import { isAllowedSecurityCarryForwardDeltaFile } from "./security-review-skip.ts";
import type { ReviewFindingRecord } from "./verdict-types.ts";

export {
  buildReviewNonPassStateArtifactName,
  buildReviewStateArtifactName,
  classifyReviewRunOrigin,
  extractShaFromDisplayTitle,
  filterWorkflowRunCandidates,
  formatCarriedForwardProvenance,
  isBaseBranchReviewEvent,
  isPriorReviewRunCandidate,
  needsResolveContextCheck,
  POLICY_DIGEST_MISMATCH,
  validatePriorReviewState,
  verifyPriorReviewRun,
};

const COMPLETED_CODE_VERDICTS = new Set(["pass", "changes-requested", "escalate", "hold"]);

export function isDependabotCarryForwardDisallowed(dependabotTier: string): boolean {
  return dependabotTier !== "" && dependabotTier !== "not-dependabot";
}

export function unseenRefusal(unseen: unknown): string {
  if (!Array.isArray(unseen)) {
    return "the review file does not say which files no reviewer was shown in full";
  }
  const files = unseen.filter((file) => typeof file?.skipped !== "boolean" || !file.skipped);
  if (files.length === 0) return "";
  const more = files.length > 1 ? ` and ${files.length - 1} more` : "";
  return `no reviewer was shown all of '${files[0]?.filename}' (${files[0]?.reason})${more}`;
}

export function isReviewCoverageComplete(params: {
  readonly coverageMode: unknown;
  readonly unseenFiles: unknown;
}): boolean {
  return (
    (params.coverageMode === "full" || params.coverageMode === "partitioned") &&
    !unseenRefusal(params.unseenFiles)
  );
}

function hasCompletePriorCoverage(state: ReviewStatePayload): boolean {
  return (
    typeof state.coverage_complete === "boolean" &&
    state.coverage_complete &&
    Array.isArray(state.unseen_files) &&
    state.unseen_files.length === 0
  );
}

function hasCleanPriorSecurityPass(state: ReviewStatePayload): boolean {
  const sec = state.security_review;
  if (sec.verdict !== "pass" || sec.findings_count !== 0 || sec.partitions.length === 0) {
    return false;
  }
  return sec.partitions.every((part) => part.verdict === "pass" && part.findings.length === 0);
}

function checkSecurityCarryForwardPreconditions(
  params: EvaluateSecurityCarryForwardParams,
): string {
  if (!params.incremental.enabled) return "incremental review disabled";
  if (!params.incremental.carryForwardSecurityOnNonSensitiveDelta) {
    return "security carry-forward disabled by configuration";
  }
  if (params.eventName === BASE_BRANCH_REVIEW_EVENTS.DISPATCH) {
    return "security carry-forward disallowed on workflow_dispatch";
  }
  if (isDependabotCarryForwardDisallowed(params.dependabotTier)) {
    return `security carry-forward disallowed on Dependabot tier '${params.dependabotTier}'`;
  }
  if (!params.priorState) return "no verified prior review state available";
  if (!params.originIsAncestor) {
    return "origin_security_reviewed_sha is not an ancestor of head_sha";
  }
  if (!hasCompletePriorCoverage(params.priorState)) {
    return "prior review did not show every changed file in full";
  }
  if (!hasCleanPriorSecurityPass(params.priorState)) {
    return "prior security-review did not pass cleanly with 0 findings";
  }
  if (
    RISK_TIER_RANK[params.currentMergeRiskTier] > RISK_TIER_RANK[params.priorState.merge_risk_tier]
  ) {
    return `merge-risk tier escalated from ${params.priorState.merge_risk_tier} to ${params.currentMergeRiskTier}`;
  }
  if (params.filesTruncated || params.commitsTruncated) {
    return "PR metadata truncated; fail-closed requires security-review";
  }
  return "";
}

export function evaluateSecurityCarryForward(
  params: EvaluateSecurityCarryForwardParams,
): SecurityCarryForwardDecision {
  const deny = (
    reason: string,
    unallowedPaths: readonly string[] = [],
  ): SecurityCarryForwardDecision =>
    Object.freeze({
      carryForward: false,
      reason,
      originSha: "",
      provenance: "",
      unallowedPaths: Object.freeze([...unallowedPaths]),
    });

  const preconditionError = checkSecurityCarryForwardPreconditions(params);
  if (preconditionError !== "" || !params.priorState) {
    return deny(preconditionError || "no verified prior review state");
  }
  const unallowedPaths = params.deltaFiles
    .filter(
      (file) =>
        !isAllowedSecurityCarryForwardDeltaFile(file, {
          allowTestOnlyDelta: params.incremental.allowTestOnlyDelta,
        }),
    )
    .map((file) => String(file?.filename ?? "<unknown>"));
  if (unallowedPaths.length > 0) {
    return deny(
      `${unallowedPaths.length} cumulative delta file(s) outside strict carry-forward allowlist`,
      unallowedPaths,
    );
  }
  const originSha = params.priorState.origin_security_reviewed_sha;
  return Object.freeze({
    carryForward: true,
    reason: `carried-forward from verified passing security-review at ${originSha.slice(0, 12)}`,
    originSha,
    provenance: formatCarriedForwardProvenance(originSha),
    unallowedPaths: Object.freeze([]),
  });
}

function sameSortedFiles(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort(compareCodeUnits);
  const b = [...right].sort(compareCodeUnits);
  return a.every((item, index) => item === b[index]);
}

function collectPriorFindingsForFiles(
  priorState: ReviewStatePayload | null,
  files: readonly string[],
): readonly ReviewFindingRecord[] {
  if (!priorState) return Object.freeze([]);
  const fileSet = new Set(files);
  const matched: ReviewFindingRecord[] = [];
  for (const part of priorState.code_review.partitions) {
    for (const finding of part.findings) {
      const findingPath = String(finding?.path ?? "").trim();
      if (findingPath === "" || fileSet.has(findingPath)) {
        matched.push(finding);
      }
    }
  }
  return Object.freeze(matched);
}

function resolveFollowUpMode(
  active: boolean,
  round: number,
  incremental: PlanIncrementalCodeReviewParams["incremental"],
) {
  if (!active || incremental.followUpMode === "full") return "full" as const;
  return round >= incremental.convergeAfterRound
    ? ("blocking-only" as const)
    : incremental.followUpMode;
}

function buildPriorPassByHash(
  active: boolean,
  incremental: PlanIncrementalCodeReviewParams["incremental"],
  priorState: ReviewStatePayload | null,
): Map<string, ReviewStatePartition> {
  const map = new Map<string, ReviewStatePartition>();
  if (!active || !incremental.partitionCache || !priorState) return map;
  if (!hasCompletePriorCoverage(priorState)) return map;
  for (const priorPart of priorState.code_review.partitions) {
    if (priorPart.verdict === "pass" && priorPart.findings.length === 0) {
      map.set(priorPart.content_hash, priorPart);
    }
  }
  return map;
}

function completedWholeCodeReview(state: ReviewStatePayload): boolean {
  const { verdict, findings_count, partitions } = state.code_review;
  return (
    COMPLETED_CODE_VERDICTS.has(verdict) &&
    typeof findings_count === "number" &&
    partitions.length > 0 &&
    partitions.every(
      (part) =>
        COMPLETED_CODE_VERDICTS.has(part.verdict) &&
        (part.verdict === "pass" || part.findings.length > 0),
    )
  );
}

function allPriorFindingsStaged(
  priorState: ReviewStatePayload,
  planned: readonly IncrementalCodePartitionPlan[],
): boolean {
  const staged = new Set<ReviewFindingRecord>();
  for (const part of planned) {
    if (part.cached) continue;
    for (const finding of part.priorFindings) staged.add(finding);
  }
  for (const priorPart of priorState.code_review.partitions) {
    for (const finding of priorPart.findings) {
      if (!staged.has(finding)) return false;
    }
  }
  return true;
}

function buildFullCodeReviewPlan(
  partitions: PlanIncrementalCodeReviewParams["partitions"],
): IncrementalCodeReviewPlan {
  const planned = partitions.map((part) =>
    Object.freeze({
      id: part.id,
      partitionId: part.partitionId,
      contentHash: part.contentHash,
      files: Object.freeze([...part.files]),
      cached: false,
      provenance: "",
      priorFindings: Object.freeze([]),
    }),
  );
  return Object.freeze({
    enabled: false,
    round: 1,
    effectiveFollowUpMode: "full" as const,
    priorHeadSha: "",
    allPartitionsCached: false,
    cachedPartitionIds: Object.freeze([]),
    activePartitionIds: Object.freeze(planned.map((p) => p.partitionId)),
    partitions: Object.freeze(planned),
    carriedForwardProvenance: "",
  });
}

export function planIncrementalCodeReview(
  params: PlanIncrementalCodeReviewParams,
): IncrementalCodeReviewPlan {
  const { incremental, partitions } = params;
  const dependabotDisallowed = isDependabotCarryForwardDisallowed(params.dependabotTier ?? "");
  const candidateState =
    !dependabotDisallowed &&
    params.priorHeadIsAncestor &&
    params.priorState &&
    completedWholeCodeReview(params.priorState)
      ? params.priorState
      : null;
  const priorCodeCoveredSecurity =
    candidateState !== null &&
    typeof candidateState.security_reviewed_separately === "boolean" &&
    !candidateState.security_reviewed_separately;
  const securityCoverageLost =
    typeof params.securityReviewWillRun === "boolean" &&
    !params.securityReviewWillRun &&
    candidateState !== null &&
    !priorCodeCoveredSecurity &&
    !hasCleanPriorSecurityPass(candidateState);
  const priorState = securityCoverageLost ? null : candidateState;
  const active = incremental.enabled && priorState !== null;
  if (!active) return buildFullCodeReviewPlan(partitions);
  const round = priorState.round + 1;
  const effectiveFollowUpMode = resolveFollowUpMode(true, round, incremental);
  const priorPassByHash = buildPriorPassByHash(true, incremental, priorState);
  const provenance = formatCarriedForwardProvenance(priorState.head_sha);
  let planned: IncrementalCodePartitionPlan[] = partitions.map((part) => {
    const matched = priorPassByHash.get(part.contentHash);
    const cached = Boolean(matched && sameSortedFiles(matched.files, part.files));
    return Object.freeze({
      id: part.id,
      partitionId: part.partitionId,
      contentHash: part.contentHash,
      files: Object.freeze([...part.files]),
      cached,
      provenance: cached ? provenance : "",
      priorFindings: cached
        ? Object.freeze([])
        : collectPriorFindingsForFiles(priorState, part.files),
    });
  });

  const nonPassStageCannotCarryAll =
    priorState.code_review.verdict !== "pass" &&
    planned.length > 0 &&
    planned.every((p) => p.cached);
  if (nonPassStageCannotCarryAll) {
    planned = partitions.map((part) =>
      Object.freeze({
        id: part.id,
        partitionId: part.partitionId,
        contentHash: part.contentHash,
        files: Object.freeze([...part.files]),
        cached: false,
        provenance: "",
        priorFindings: collectPriorFindingsForFiles(priorState, part.files),
      }),
    );
  }
  if (priorState.code_review.verdict !== "pass" && !allPriorFindingsStaged(priorState, planned)) {
    return buildFullCodeReviewPlan(partitions);
  }

  const cachedPartitionIds = planned.filter((p) => p.cached).map((p) => p.partitionId);
  const activePartitionIds = planned.filter((p) => !p.cached).map((p) => p.partitionId);
  const allPartitionsCached = planned.length > 0 && activePartitionIds.length === 0;

  return Object.freeze({
    enabled: true,
    round,
    effectiveFollowUpMode,
    priorHeadSha: priorState.head_sha,
    allPartitionsCached,
    cachedPartitionIds: Object.freeze(cachedPartitionIds),
    activePartitionIds: Object.freeze(activePartitionIds),
    partitions: Object.freeze(planned),
    carriedForwardProvenance: allPartitionsCached ? provenance : "",
  });
}
