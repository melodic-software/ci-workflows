import { BYTES_PER_KB } from "#shared/kernel/index.ts";
import { utf8ByteLength } from "#shared/runtime/index.ts";

import {
  classifyDiffFile,
  type DiffFileCategory,
  type DiffFileInput,
  deduplicateIdenticalPatchCopies,
  deduplicateSyncedPluginCopies,
  TIER2_MAX_FILES_FOR_FETCH,
} from "./diff-classify.ts";
import {
  type ClassifiedDiffFile,
  type DedupedSummary,
  type DiffCoverageMode,
  expandPieces,
  type FinalizedPartition,
  finalizePackedPartitions,
  finalizePartition,
  PARTITION_MAX_BYTES,
  PARTITION_MAX_FILES,
  type PartitionPrMeta,
  packPiecesIntoPartitions,
  statFileMeta,
} from "./diff-summary.ts";
import { buildTier3Partitions } from "./diff-tier3.ts";
import { findUnseenFiles, type UnseenDiffFile } from "./diff-unseen.ts";

export const TIER1_MAX_BYTES = 150 * BYTES_PER_KB;
export const TIER1_MAX_FILES = 30;
export const TIER2_MAX_BYTES = 1800 * BYTES_PER_KB;
export const TIER2_MAX_FILES = TIER2_MAX_FILES_FOR_FETCH;
export const MAX_PARTITIONS = 12;
export { PARTITION_MAX_BYTES, PARTITION_MAX_FILES };

export interface PartitionPrDiffParams {
  readonly files: readonly DiffFileInput[];
  readonly patchesByPath?:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>
    | undefined;
  readonly verifiedCopyMap?:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>
    | undefined;
  readonly prNumber?: number | undefined;
  readonly headSha?: string | undefined;
  readonly baseRef?: string | undefined;
  readonly mergeBase?: string | undefined;
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly requireFullPatches?: boolean | undefined;
  readonly maxPartitions?: number | undefined;
}

export interface DiffRiskInputFile {
  readonly filename: string;
  readonly status?: string | undefined;
  readonly oldFilename?: string | null | undefined;
  readonly oldMode?: string | undefined;
  readonly newMode?: string | undefined;
  readonly isBinary?: boolean | undefined;
  readonly isSubmodule?: boolean | undefined;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
}

export interface PartitionPrDiffSummary {
  readonly totalFiles: number;
  readonly reviewableFiles: number;
  readonly totalReviewableBytes: number;
  readonly partitionCount: number;
  readonly tier: 1 | 2 | 3;
  readonly coverageMode: DiffCoverageMode;
}

export interface PartitionPrDiffResult {
  readonly tier: 1 | 2 | 3;
  readonly coverageMode: DiffCoverageMode;
  readonly partitions: readonly FinalizedPartition[];
  readonly dedupedSummary: DedupedSummary;
  readonly riskInputFiles: readonly DiffRiskInputFile[];
  /** Changed files that no partition shows in full. */
  readonly unseenFiles: readonly UnseenDiffFile[];
  readonly summary: PartitionPrDiffSummary;
}

function collectClassifiedFiles(
  files: readonly DiffFileInput[],
  patchesByPath: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  verifiedCopyMap?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): {
  readonly allFiles: readonly ClassifiedDiffFile[];
  readonly prePatchReviewableCount: number;
} {
  const getPatch = (p: string): string =>
    patchesByPath instanceof Map
      ? (patchesByPath.get(p) ?? "")
      : ((patchesByPath as Readonly<Record<string, string>>)[p] ?? "");

  const deduped = new Map<string, ClassifiedDiffFile>();
  for (const raw of files) {
    if (!raw?.filename || deduped.has(raw.filename)) continue;
    const classified = classifyDiffFile(raw);
    const patchText = getPatch(raw.filename);
    const additions = raw.additions ?? 0;
    const deletions = raw.deletions ?? 0;
    deduped.set(raw.filename, {
      filename: raw.filename,
      oldFilename: raw.oldFilename ?? null,
      status: String(raw.status ?? "M"),
      oldMode: raw.oldMode ?? "",
      newMode: raw.newMode ?? "",
      oldBlob: raw.oldBlob,
      newBlob: raw.newBlob,
      additions,
      deletions,
      changes: raw.changes ?? additions + deletions,
      isBinary: Boolean(raw.isBinary),
      isSubmodule: Boolean(raw.isSubmodule),
      isSkippedPath: Boolean(raw.isSkippedPath),
      comesFromSkippedPath: Boolean(raw.comesFromSkippedPath),
      isProtectedPath: Boolean(raw.isProtectedPath),
      ...classified,
      patchText,
      patchBytes: patchText ? utf8ByteLength(patchText) : 0,
    });
  }
  const blobDeduped = deduplicateSyncedPluginCopies(Object.freeze([...deduped.values()]));
  const prePatchReviewableCount = blobDeduped.filter((f) => f.category === "reviewable").length;
  const allFiles = deduplicateIdenticalPatchCopies(blobDeduped, {
    verifiedCopyMap,
  });
  return { allFiles, prePatchReviewableCount };
}

function buildDedupedSummary(allFiles: readonly ClassifiedDiffFile[]): DedupedSummary {
  const filesIn = (category: DiffFileCategory) => allFiles.filter((f) => f.category === category);
  const namesIn = (...categories: readonly DiffFileCategory[]) =>
    Object.freeze(allFiles.filter((f) => categories.includes(f.category)).map((f) => f.filename));
  const renamesIn = (category: DiffFileCategory) =>
    Object.freeze(
      filesIn(category).map((f) => ({
        filename: f.filename,
        old_filename: f.oldFilename,
      })),
    );
  return Object.freeze({
    pure_renames: renamesIn("pure_rename"),
    copies_unchanged: renamesIn("copy_unchanged"),
    generated_media: namesIn("generated_media", "marked_vendored", "skipped_path"),
    binaries: namesIn("binary"),
    submodules: namesIn("submodule"),
  });
}

function buildRiskInputFiles(
  allFiles: readonly ClassifiedDiffFile[],
): readonly DiffRiskInputFile[] {
  return Object.freeze(
    allFiles.map((f) =>
      Object.freeze({
        filename: f.filename,
        ...(f.status ? { status: f.status } : {}),
        ...(f.oldFilename ? { oldFilename: f.oldFilename } : {}),
        ...(f.oldMode ? { oldMode: f.oldMode } : {}),
        ...(f.newMode ? { newMode: f.newMode } : {}),
        ...(f.isBinary ? { isBinary: true } : {}),
        ...(f.isSubmodule ? { isSubmodule: true } : {}),
        additions: f.additions,
        deletions: f.deletions,
        changes: f.changes,
      }),
    ),
  );
}

function buildTier1Partitions(
  reviewable: readonly ClassifiedDiffFile[],
  dedupedSummary: DedupedSummary,
  prMeta: PartitionPrMeta,
): readonly FinalizedPartition[] {
  const diffText =
    reviewable
      .map((f) => f.patchText)
      .filter(Boolean)
      .join("") || "# No reviewable text diff lines (see manifest.json deduped_summary).\n";
  return Object.freeze([
    finalizePartition({
      index: 1,
      totalPartitions: 1,
      tier: 1,
      coverageMode: "full",
      partitionMode: "full",
      diffFile: "pr.diff",
      diffText,
      filesMeta: reviewable.map(statFileMeta),
      requiredFilesReviewed: reviewable.map((f) => f.filename),
      dedupedSummary,
      prMeta,
    }),
  ]);
}

function buildPlanResponse(params: {
  readonly tier: 1 | 2 | 3;
  readonly coverageMode: DiffCoverageMode;
  readonly partitions: readonly FinalizedPartition[];
  readonly dedupedSummary: DedupedSummary;
  readonly riskInputFiles: readonly DiffRiskInputFile[];
  readonly allFiles: readonly ClassifiedDiffFile[];
  readonly reviewableFiles: number;
  readonly totalReviewableBytes: number;
}): PartitionPrDiffResult {
  return Object.freeze({
    tier: params.tier,
    coverageMode: params.coverageMode,
    partitions: params.partitions,
    dedupedSummary: params.dedupedSummary,
    riskInputFiles: params.riskInputFiles,
    unseenFiles: findUnseenFiles(params.allFiles, params.partitions),
    summary: Object.freeze({
      totalFiles: params.allFiles.length,
      reviewableFiles: params.reviewableFiles,
      totalReviewableBytes: params.totalReviewableBytes,
      partitionCount: params.partitions.length,
      tier: params.tier,
      coverageMode: params.coverageMode,
    }),
  });
}

export function partitionPrDiff({
  files,
  patchesByPath = new Map<string, string>(),
  verifiedCopyMap,
  prNumber = 0,
  headSha = "",
  baseRef = "main",
  mergeBase = "",
  title = "",
  body = "",
  requireFullPatches = false,
  maxPartitions,
}: PartitionPrDiffParams): PartitionPrDiffResult {
  const effectiveMaxPartitions =
    typeof maxPartitions === "number" && Number.isInteger(maxPartitions) && maxPartitions >= 1
      ? Math.min(maxPartitions, MAX_PARTITIONS)
      : MAX_PARTITIONS;
  const { allFiles, prePatchReviewableCount } = collectClassifiedFiles(
    files,
    patchesByPath,
    verifiedCopyMap,
  );
  const reviewable = allFiles.filter((f) => f.category === "reviewable");
  const hasMissingNonTierAPatch = reviewable.some(
    (f) => f.riskTier !== "A" && f.changes > 0 && !f.patchText,
  );
  const preserveTier3FromFetchCap =
    prePatchReviewableCount > TIER2_MAX_FILES && hasMissingNonTierAPatch;

  if (requireFullPatches) {
    const scope =
      reviewable.length <= TIER2_MAX_FILES && !preserveTier3FromFetchCap
        ? reviewable
        : reviewable.filter((f) => f.riskTier === "A");
    const missing = scope.find((f) => f.changes > 0 && !f.patchText);
    if (missing) {
      throw new Error(`missing unified diff patch for reviewable file '${missing.filename}'`);
    }
  }

  const dedupedSummary = buildDedupedSummary(allFiles);
  const riskInputFiles = buildRiskInputFiles(allFiles);
  const prMeta: PartitionPrMeta = {
    prNumber,
    headSha,
    baseRef,
    mergeBase,
    title,
    body,
  };
  const totalReviewableBytes = reviewable.reduce((s, f) => s + f.patchBytes, 0);
  const base = {
    dedupedSummary,
    riskInputFiles,
    allFiles,
    reviewableFiles: reviewable.length,
    totalReviewableBytes,
  };

  if (
    !preserveTier3FromFetchCap &&
    totalReviewableBytes <= TIER1_MAX_BYTES &&
    reviewable.length <= TIER1_MAX_FILES
  ) {
    return buildPlanResponse({
      ...base,
      tier: 1,
      coverageMode: "full",
      partitions: buildTier1Partitions(reviewable, dedupedSummary, prMeta),
    });
  }

  if (
    !preserveTier3FromFetchCap &&
    totalReviewableBytes <= TIER2_MAX_BYTES &&
    reviewable.length <= TIER2_MAX_FILES
  ) {
    const packed = packPiecesIntoPartitions(expandPieces(reviewable));
    if (packed.length <= MAX_PARTITIONS) {
      return buildPlanResponse({
        ...base,
        tier: 2,
        coverageMode: "partitioned",
        partitions: finalizePackedPartitions(packed, {
          totalPartitions: packed.length,
          tier: 2,
          coverageMode: "partitioned",
          dedupedSummary,
          prMeta,
        }),
      });
    }
  }

  return buildPlanResponse({
    ...base,
    tier: 3,
    coverageMode: "risk-prioritized",
    partitions: buildTier3Partitions({
      reviewable,
      dedupedSummary,
      prMeta,
      maxPartitions: effectiveMaxPartitions,
    }),
  });
}
