/**
 * Incremental review state helpers for `reduce-pr-verdicts`:
 * injects verified cached partition passes and writes self-bound `review-state.json`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  type CarriedForwardStageInput,
  type CoverageMode,
  type MergeRiskTier,
  type PartitionVerdictEntry,
  REVIEW_STATE_SCHEMA_VERSION,
  type ReducedPipelineVerdicts,
  type ReviewFindingRecord,
  type ReviewStatePartition,
  type ReviewStatePayload,
} from "#automation-core";

export interface StagedIncrementalPlan {
  readonly round?: number | undefined;
  readonly policyDigest?: string | undefined;
  readonly baseSha?: string | undefined;
  readonly mergeBase?: string | undefined;
  readonly originSecurityReviewedSha?: string | undefined;
  readonly codeCarriedForward?: CarriedForwardStageInput | undefined;
  readonly securityCarriedForward?: CarriedForwardStageInput | undefined;
  readonly cachedCodePartitionIds?: readonly string[] | undefined;
  readonly cachedCodeProvenance?: string | undefined;
  readonly partitionContentHashes?:
    | Readonly<Record<string, string>>
    | undefined;
}

export function readStagedIncrementalPlan(
  payload: Readonly<Record<string, unknown>>,
): StagedIncrementalPlan | null {
  const filePath =
    typeof payload.incrementalPlanFile === "string"
      ? payload.incrementalPlanFile.trim()
      : "";
  if (filePath !== "" && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as StagedIncrementalPlan;
      }
    } catch {
      return null;
    }
  }
  if (
    payload.incrementalPlan &&
    typeof payload.incrementalPlan === "object" &&
    !Array.isArray(payload.incrementalPlan)
  ) {
    return payload.incrementalPlan as StagedIncrementalPlan;
  }
  return null;
}

/** Merge verified cached zero-finding partition passes into `codeVerdictsByPartition`. */
export function mergeCachedCodePartitions(params: {
  readonly partitions: readonly {
    readonly id: string;
    readonly partitionId: string;
    readonly requiredFilesReviewed?: readonly string[] | undefined;
  }[];
  readonly baseVerdicts: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly plan: StagedIncrementalPlan | null;
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
}): Record<string, PartitionVerdictEntry | null> {
  const merged: Record<string, PartitionVerdictEntry | null> = {
    ...params.baseVerdicts,
  };
  const cachedIds = new Set(params.plan?.cachedCodePartitionIds ?? []);
  if (cachedIds.size === 0) return merged;
  for (const part of params.partitions) {
    if (!cachedIds.has(part.partitionId)) continue;
    if (merged[part.partitionId]?.data) continue;
    merged[part.partitionId] = {
      leg: "carried-forward",
      data: {
        head_sha: params.headSha,
        coverage_mode: params.expectedCoverageMode,
        files_reviewed: [...(part.requiredFilesReviewed ?? [])],
        verdict: "pass",
        findings: [],
        summary: `Carried forward from ${params.plan?.cachedCodeProvenance || "prior passing review"}`,
      },
    };
  }
  return merged;
}

function buildStagePartitionSnapshots(params: {
  readonly partitions: readonly {
    readonly id: string;
    readonly partitionId: string;
    readonly requiredFilesReviewed?: readonly string[] | undefined;
  }[];
  readonly contentHashes: Readonly<Record<string, string>>;
  readonly verdicts: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly stageVerdict: string;
  readonly stageProvenance: string;
  readonly carriedForward: boolean;
}): readonly ReviewStatePartition[] {
  return params.partitions.map((part) => {
    const entry = params.verdicts[part.partitionId];
    const data = entry?.data;
    const findings: readonly ReviewFindingRecord[] = Array.isArray(
      data?.findings,
    )
      ? data.findings
      : [];
    const verdict = params.carriedForward
      ? params.stageVerdict
      : String(data?.verdict ?? params.stageVerdict);
    const provenance =
      entry?.leg === "carried-forward" || params.carriedForward
        ? params.stageProvenance
        : String(entry?.leg ?? params.stageProvenance);
    return {
      partition_id: part.partitionId,
      content_hash:
        params.contentHashes[part.partitionId] ??
        params.contentHashes[part.id] ??
        "0".repeat(64),
      files: [...(part.requiredFilesReviewed ?? [])],
      verdict,
      provenance,
      findings,
    };
  });
}

function normalizeRiskTier(raw: unknown): MergeRiskTier {
  if (
    raw === "low" ||
    raw === "medium" ||
    raw === "high" ||
    raw === "critical"
  ) {
    return raw;
  }
  return "medium";
}

function resolveOriginSecuritySha(
  reduced: ReducedPipelineVerdicts,
  plan: StagedIncrementalPlan | null,
  headSha: string,
): string {
  if (plan?.securityCarriedForward?.originSha) {
    return plan.securityCarriedForward.originSha;
  }
  if (reduced.securityVerdict === "pass") {
    return headSha;
  }
  return plan?.originSecurityReviewedSha || headSha;
}

function collectPartitionContentHashes(
  partitionSummary: Readonly<Record<string, unknown>>,
  plan: StagedIncrementalPlan | null,
): Record<string, string> {
  const contentHashes: Record<string, string> = {
    ...(plan?.partitionContentHashes ?? {}),
  };
  const summaryParts = Array.isArray(partitionSummary.partitions)
    ? partitionSummary.partitions
    : [];
  for (const item of summaryParts) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const pid = String(rec.partitionId ?? "");
    const hash = String(rec.contentHash ?? "");
    if (pid && hash) contentHashes[pid] = hash;
  }
  return contentHashes;
}

function resolveStateBindingInputs(
  payload: Readonly<Record<string, unknown>>,
  plan: StagedIncrementalPlan | null,
) {
  const headSha = String(payload.headSha ?? "");
  const policyDigest = String(plan?.policyDigest ?? payload.policyDigest ?? "");
  const baseSha = String(plan?.baseSha ?? payload.baseSha ?? "");
  const mergeBase = String(plan?.mergeBase ?? payload.mergeBase ?? "");
  if (!headSha || !policyDigest || !baseSha || !mergeBase) return null;
  return { headSha, policyDigest, baseSha, mergeBase };
}

/** Write self-bound `review-state.json` when `reviewStateOutFile` is configured. */
export function writeReviewStateIfRequested(params: {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly partitionSummary: Readonly<Record<string, unknown>>;
  readonly partitions: readonly {
    readonly id: string;
    readonly partitionId: string;
    readonly requiredFilesReviewed?: readonly string[] | undefined;
  }[];
  readonly codeVerdicts: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly securityVerdicts: Readonly<
    Record<string, PartitionVerdictEntry | null>
  >;
  readonly reduced: ReducedPipelineVerdicts;
  readonly plan: StagedIncrementalPlan | null;
}): void {
  const outFile =
    typeof params.payload.reviewStateOutFile === "string"
      ? params.payload.reviewStateOutFile.trim()
      : "";
  if (outFile === "") return;

  const binding = resolveStateBindingInputs(params.payload, params.plan);
  if (!binding) return;
  const contentHashes = collectPartitionContentHashes(
    params.partitionSummary,
    params.plan,
  );

  const state: ReviewStatePayload = {
    schema_version: REVIEW_STATE_SCHEMA_VERSION,
    repository: String(params.payload.repository ?? ""),
    pr_number: Number(params.payload.prNumber ?? 0),
    run_id: Number(params.payload.runId ?? 0),
    run_attempt: Number(params.payload.runAttempt ?? 1),
    round: Number(params.plan?.round ?? 1),
    base_ref: String(params.payload.baseRef ?? "main"),
    base_sha: binding.baseSha,
    merge_base: binding.mergeBase,
    head_sha: binding.headSha,
    origin_security_reviewed_sha: resolveOriginSecuritySha(
      params.reduced,
      params.plan,
      binding.headSha,
    ),
    merge_risk_tier: normalizeRiskTier(params.payload.mergeRiskTier),
    policy_digest: binding.policyDigest,
    code_review: {
      verdict: params.reduced.codeVerdict,
      provenance: params.reduced.codeProvenance,
      findings_count: params.reduced.codeFindingsCount ?? 0,
      partitions: buildStagePartitionSnapshots({
        partitions: params.partitions,
        contentHashes,
        verdicts: params.codeVerdicts,
        stageVerdict: params.reduced.codeVerdict,
        stageProvenance: params.reduced.codeProvenance,
        carriedForward: Boolean(params.plan?.codeCarriedForward),
      }),
    },
    security_review: {
      verdict: params.reduced.securityVerdict,
      provenance: params.reduced.securityProvenance,
      findings_count: params.reduced.securityFindingsCount ?? 0,
      partitions: buildStagePartitionSnapshots({
        partitions: params.partitions,
        contentHashes,
        verdicts: params.securityVerdicts,
        stageVerdict: params.reduced.securityVerdict,
        stageProvenance: params.reduced.securityProvenance,
        carriedForward: Boolean(params.plan?.securityCarriedForward),
      }),
    },
  };

  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(state, null, 2), "utf8");
}
