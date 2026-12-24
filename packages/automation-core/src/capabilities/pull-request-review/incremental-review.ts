/**
 * Pure zero-trust incremental & convergent PR review planner.
 * Evaluates fail-closed `security-review` carry-forward and plans partition-cached
 * convergent follow-up `code-review`. Zero Node builtins, zero I/O.
 */

import type {
  EvaluateSecurityCarryForwardParams,
  IncrementalCodePartitionPlan,
  IncrementalCodeReviewPlan,
  PlanIncrementalCodeReviewParams,
  ReviewStatePartition,
  ReviewStatePayload,
  SecurityCarryForwardDecision,
} from "./incremental-review-types.ts";
import {
  buildReviewStateArtifactName,
  formatCarriedForwardProvenance,
  isPriorReviewRunCandidate,
  POLICY_DIGEST_MISMATCH,
  RISK_TIER_RANK,
  validatePriorReviewState,
  verifyPriorReviewRun,
} from "./incremental-review-verify.ts";
import { isAllowedSecurityCarryForwardDeltaFile } from "./security-review-skip.ts";
import type { ReviewFindingRecord } from "./verdict-types.ts";

export {
  buildReviewStateArtifactName,
  formatCarriedForwardProvenance,
  isPriorReviewRunCandidate,
  POLICY_DIGEST_MISMATCH,
  validatePriorReviewState,
  verifyPriorReviewRun,
};

const DISALLOWED_DEPENDABOT_TIERS = new Set(["review", "review-required", "manual-review"]);

function hasCleanPriorSecurityPass(state: ReviewStatePayload): boolean {
  const sec = state.security_review;
  if (sec.verdict !== "pass" || sec.findings_count !== 0) return false;
  return sec.partitions.every((part) => part.verdict === "pass" && part.findings.length === 0);
}

function checkSecurityCarryForwardPreconditions(
  params: EvaluateSecurityCarryForwardParams,
): string {
  if (!params.incremental.enabled) return "incremental review disabled";
  if (!params.incremental.carryForwardSecurityOnNonSensitiveDelta) {
    return "security carry-forward disabled by configuration";
  }
  if (params.eventName === "workflow_dispatch") {
    return "security carry-forward disallowed on workflow_dispatch";
  }
  if (DISALLOWED_DEPENDABOT_TIERS.has(params.dependabotTier)) {
    return `security carry-forward disallowed on Dependabot tier '${params.dependabotTier}'`;
  }
  if (!params.priorState) return "no verified prior review state available";
  if (!params.originIsAncestor) {
    return "origin_security_reviewed_sha is not an ancestor of head_sha";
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

/**
 * Strictly fail-closed all-or-nothing PR-wide `security-review` carry-forward evaluator
 * computed cumulatively from `origin_security_reviewed_sha` to current `head_sha`.
 */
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
  const byName = (x: string, y: string) => (x < y ? -1 : Number(x > y));
  const a = [...left].sort(byName);
  const b = [...right].sort(byName);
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
  for (const priorPart of priorState.code_review.partitions) {
    if (priorPart.verdict === "pass" && priorPart.findings.length === 0) {
      map.set(priorPart.content_hash, priorPart);
    }
  }
  return map;
}

function passedWholeCodeReview(state: ReviewStatePayload): boolean {
  const { verdict, partitions } = state.code_review;
  return (
    verdict === "pass" &&
    partitions.length > 0 &&
    partitions.every((part) => part.verdict === "pass")
  );
}

/**
 * Plan partition-cached and convergent follow-up `code-review` execution. Every state
 * passed this check for the one before it, so the chain starts with a full review.
 */
export function planIncrementalCodeReview(
  params: PlanIncrementalCodeReviewParams,
): IncrementalCodeReviewPlan {
  const { incremental, partitions } = params;
  const priorState =
    params.priorState && passedWholeCodeReview(params.priorState) ? params.priorState : null;
  const active = incremental.enabled && priorState !== null;
  const round = active ? priorState.round + 1 : 1;
  const effectiveFollowUpMode = resolveFollowUpMode(active, round, incremental);
  const priorPassByHash = buildPriorPassByHash(active, incremental, priorState);
  const provenance = active ? formatCarriedForwardProvenance(priorState.head_sha) : "";
  const planned: IncrementalCodePartitionPlan[] = partitions.map((part) => {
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

  const cachedPartitionIds = planned.filter((p) => p.cached).map((p) => p.partitionId);
  const activePartitionIds = planned.filter((p) => !p.cached).map((p) => p.partitionId);
  const allPartitionsCached = planned.length > 0 && activePartitionIds.length === 0;

  return Object.freeze({
    enabled: active,
    round,
    effectiveFollowUpMode,
    priorHeadSha: active ? priorState.head_sha : "",
    allPartitionsCached,
    cachedPartitionIds: Object.freeze(cachedPartitionIds),
    activePartitionIds: Object.freeze(activePartitionIds),
    partitions: Object.freeze(planned),
    carriedForwardProvenance: allPartitionsCached ? provenance : "",
  });
}
