import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  type CarriedForwardStageInput,
  CODEX_FALLBACK_PROVENANCE,
  type CoverageMode,
  formatCarriedForwardProvenance,
  isReviewCoverageComplete,
  type MergeRiskTier,
  type PartitionVerdictEntry,
  REVIEW_STATE_SCHEMA_VERSION,
  type ReducedPipelineVerdicts,
  type ReviewFindingRecord,
  type ReviewStatePartition,
  type ReviewStatePayload,
  validatePartitionReviewOutput,
} from "#automation-core";

import { asRecord } from "./auto-merge-snapshot.ts";
import { readTrimmedString } from "./payload.ts";
import type { PartitionArtifactSpec } from "./pr-verdict-artifacts.ts";
import { toCoverageMode } from "./pr-verdict-normalize.ts";

interface ReviewedPartitionSpec extends PartitionArtifactSpec {
  readonly requiredFilesReviewed?: readonly string[] | undefined;
}

export interface StagedIncrementalPlan {
  readonly releasable?: boolean;
  readonly heldReview?: ReviewStatePayload;
  readonly round?: number | undefined;
  readonly policyDigest?: string | undefined;
  readonly baseSha?: string | undefined;
  readonly mergeBase?: string | undefined;
  readonly mergeBaseTree?: string | undefined;
  readonly originSecurityReviewedSha?: string | undefined;
  readonly codeCarriedForward?: CarriedForwardStageInput | undefined;
  readonly securityCarriedForward?: CarriedForwardStageInput | undefined;
  readonly cachedCodePartitionIds?: readonly string[] | undefined;
  readonly cachedCodeProvenance?: string | undefined;
  readonly partitionContentHashes?: Readonly<Record<string, string>> | undefined;
}

export function readStagedIncrementalPlan(
  payload: Readonly<Record<string, unknown>>,
): StagedIncrementalPlan | null {
  const filePath = readTrimmedString(payload.incrementalPlanFile);
  if (filePath !== "" && existsSync(filePath)) {
    try {
      const parsed = asRecord(JSON.parse(readFileSync(filePath, "utf8")));
      if (parsed !== null) return parsed;
    } catch {
      return null;
    }
  }
  return asRecord(payload.incrementalPlan);
}

export function mergeCachedCodePartitions(params: {
  readonly partitions: readonly ReviewedPartitionSpec[];
  readonly baseVerdicts: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly plan: StagedIncrementalPlan | null;
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
}): Record<string, PartitionVerdictEntry | null> {
  const merged: Record<string, PartitionVerdictEntry | null> = { ...params.baseVerdicts };
  const cachedIds = new Set(params.plan?.cachedCodePartitionIds ?? []);
  if (cachedIds.size === 0) return merged;
  for (const part of params.partitions) {
    if (!cachedIds.has(part.partitionId)) continue;
    if (merged[part.partitionId]?.data) continue;
    merged[part.partitionId] = {
      leg: "carried-forward",
      data: {
        head_sha: params.headSha,
        partition_id: part.partitionId,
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

function resolveSnapshotPartitionVerdict(params: {
  readonly stage: "code-review" | "security-review";
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
  readonly part: ReviewedPartitionSpec;
  readonly entry: PartitionVerdictEntry | null;
  readonly stageVerdict: string;
  readonly stageProvenance: string;
  readonly refused: boolean;
}): { readonly verdict: string; readonly findings: readonly ReviewFindingRecord[] } {
  if (params.stageVerdict === "skip") {
    return { verdict: "skip", findings: [] };
  }
  const validated = validatePartitionReviewOutput({
    stage: params.stage,
    partition: params.part,
    entry: params.entry,
    headSha: params.headSha,
    expectedCoverageMode: params.expectedCoverageMode,
  });
  const isMissingEntry = !params.entry?.data || typeof params.entry.data !== "object";
  if (isMissingEntry && params.refused) return { verdict: "waiting", findings: [] };
  if (!validated.ok && isMissingEntry && params.stageProvenance === CODEX_FALLBACK_PROVENANCE) {
    return { verdict: params.stageVerdict, findings: [] };
  }
  return { verdict: validated.verdict, findings: validated.findings };
}

function buildStagePartitionSnapshots(params: {
  readonly stage: "code-review" | "security-review";
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
  readonly partitions: readonly ReviewedPartitionSpec[];
  readonly contentHashes: Readonly<Record<string, string>>;
  readonly verdicts: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly stageVerdict: string;
  readonly stageProvenance: string;
  readonly carriedForward: boolean;
  readonly refused: boolean;
  readonly cachedProvenance?: string | undefined;
}): readonly ReviewStatePartition[] {
  return params.partitions.map((part) => {
    const contentHash =
      params.contentHashes[part.partitionId] ?? params.contentHashes[part.id] ?? "0".repeat(64);
    const files = [...(part.requiredFilesReviewed ?? [])];
    if (params.carriedForward) {
      return {
        partition_id: part.partitionId,
        content_hash: contentHash,
        files,
        verdict: params.stageVerdict,
        provenance: params.stageProvenance,
        findings: [],
      };
    }
    const entry = params.verdicts[part.partitionId] ?? params.verdicts[part.id] ?? null;
    const { verdict, findings } = resolveSnapshotPartitionVerdict({
      stage: params.stage,
      headSha: params.headSha,
      expectedCoverageMode: params.expectedCoverageMode,
      part,
      entry,
      stageVerdict: params.stageVerdict,
      stageProvenance: params.stageProvenance,
      refused: params.refused,
    });
    const cached = entry?.leg === "carried-forward" ? params.cachedProvenance : undefined;
    const provenance = cached ?? String(entry?.leg ?? params.stageProvenance);
    return {
      partition_id: part.partitionId,
      content_hash: contentHash,
      files,
      verdict,
      provenance,
      findings,
    };
  });
}

function normalizeRiskTier(raw: unknown): MergeRiskTier {
  if (raw === "low" || raw === "medium" || raw === "high" || raw === "critical") {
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
  if (reduced.securityVerdict === "pass" && reduced.securityFindingsCount === 0) {
    return headSha;
  }
  return plan?.originSecurityReviewedSha || headSha;
}

function collectPartitionContentHashes(
  partitionSummary: Readonly<Record<string, unknown>>,
  plan: StagedIncrementalPlan | null,
): Record<string, string> {
  const contentHashes: Record<string, string> = { ...(plan?.partitionContentHashes ?? {}) };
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

function readSecurityReviewedSeparately(
  payload: Readonly<Record<string, unknown>>,
): boolean | undefined {
  const summaryFile = readTrimmedString(payload.partitionSummaryFile);
  if (summaryFile !== "") {
    const manifestFile = path.join(path.dirname(summaryFile), "manifest.json");
    if (existsSync(manifestFile)) {
      try {
        const parsed = asRecord(JSON.parse(readFileSync(manifestFile, "utf8")));
        if (typeof parsed?.security_reviewed_separately === "boolean") {
          return parsed.security_reviewed_separately;
        }
      } catch {
        return undefined;
      }
    }
  }
  if (typeof payload.runSecurityReview !== "boolean") return undefined;
  const rawCodex = asRecord(payload.codexFallback);
  const securityClaudeDisabled = Boolean(
    rawCodex?.securityClaudeDisabled ?? payload.securityClaudeDisabled,
  );
  return payload.runSecurityReview && !securityClaudeDisabled;
}

export function buildReviewStateIfRequested(params: {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly partitionSummary: Readonly<Record<string, unknown>>;
  readonly partitions: readonly ReviewedPartitionSpec[];
  readonly codeVerdicts: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly securityVerdicts: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly reduced: ReducedPipelineVerdicts;
  readonly plan: StagedIncrementalPlan | null;
}): ReviewStatePayload | undefined {
  const outFile = readTrimmedString(params.payload.reviewStateOutFile);
  if (outFile === "") return;

  const binding = resolveStateBindingInputs(params.payload, params.plan);
  if (!binding) return;
  const contentHashes = collectPartitionContentHashes(params.partitionSummary, params.plan);
  const expectedCoverageMode = toCoverageMode(params.partitionSummary.coverage_mode);
  const securityReviewedSeparately = readSecurityReviewedSeparately(params.payload);
  const refusedStages = params.reduced.waiting?.stages ?? [];

  const state: ReviewStatePayload = {
    schema_version: REVIEW_STATE_SCHEMA_VERSION,
    repository: String(params.payload.repository ?? ""),
    pr_number: Number(params.payload.prNumber ?? 0),
    run_id: Number(params.payload.runId ?? 0),
    run_attempt: Number(params.payload.runAttempt ?? 1),
    round: Number(params.plan?.round ?? 1),
    base_ref: String(params.payload.baseRef ?? ""),
    base_sha: binding.baseSha,
    merge_base: binding.mergeBase,
    merge_base_tree: params.plan?.mergeBaseTree,
    head_sha: binding.headSha,
    origin_security_reviewed_sha: resolveOriginSecuritySha(
      params.reduced,
      params.plan,
      binding.headSha,
    ),
    merge_risk_tier: normalizeRiskTier(params.payload.mergeRiskTier),
    policy_digest: binding.policyDigest,
    ...(securityReviewedSeparately === undefined
      ? {}
      : { security_reviewed_separately: securityReviewedSeparately }),
    coverage_complete: isReviewCoverageComplete({
      coverageMode: params.partitionSummary.coverage_mode,
      unseenFiles: params.partitionSummary.unseen_files,
    }),
    unseen_files: params.partitionSummary.unseen_files as ReviewStatePayload["unseen_files"],
    code_review: {
      verdict: params.reduced.codeVerdict,
      provenance: params.reduced.codeProvenance,
      findings_count: params.reduced.codeFindingsCount,
      partitions: buildStagePartitionSnapshots({
        stage: "code-review",
        headSha: binding.headSha,
        expectedCoverageMode,
        partitions: params.partitions,
        contentHashes,
        verdicts: params.codeVerdicts,
        stageVerdict: params.reduced.codeVerdict,
        stageProvenance: params.reduced.codeProvenance,
        carriedForward: Boolean(params.plan?.codeCarriedForward),
        refused: refusedStages.includes("code-review"),
        cachedProvenance: params.plan?.cachedCodeProvenance
          ? formatCarriedForwardProvenance(params.plan.cachedCodeProvenance)
          : undefined,
      }),
    },
    security_review: {
      verdict: params.reduced.securityVerdict,
      provenance: params.reduced.securityProvenance,
      skip_reason: params.reduced.securitySkipReason,
      findings_count: params.reduced.securityFindingsCount,
      partitions: buildStagePartitionSnapshots({
        stage: "security-review",
        headSha: binding.headSha,
        expectedCoverageMode,
        partitions: params.partitions,
        contentHashes,
        verdicts: params.securityVerdicts,
        stageVerdict: params.reduced.securityVerdict,
        stageProvenance: params.reduced.securityProvenance,
        carriedForward: Boolean(params.plan?.securityCarriedForward),
        refused: refusedStages.includes("security-review"),
      }),
    },
  };

  return state;
}
