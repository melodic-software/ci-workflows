/**
 * Pure 3-tier adaptive PR diff partitioner (`full` / `partitioned` / `risk-prioritized`).
 * Enforces <=12 partitions, <=150 KB and <=25 files per partition, without partial fallback.
 * Zero Node builtins, zero I/O.
 */

import { BYTES_PER_KB } from "#shared/kernel/index.ts";
import { utf8ByteLength } from "#shared/runtime/index.ts";

import { classifyDiffFile, type DiffFileInput } from "./diff-classify.ts";
import {
  type ClassifiedDiffFile,
  type DedupedSummary,
  type DiffCoverageMode,
  expandPieces,
  type FinalizedPartition,
  finalizePartition,
  PARTITION_MAX_BYTES,
  PARTITION_MAX_FILES,
  type PartitionPrMeta,
  packPiecesIntoPartitions,
} from "./diff-summary.ts";
import { buildTier3Partitions } from "./diff-tier3.ts";

export const TIER1_MAX_BYTES = 150 * BYTES_PER_KB;
export const TIER1_MAX_FILES = 30;
export const TIER2_MAX_BYTES = 1800 * BYTES_PER_KB;
export const TIER2_MAX_FILES = 300;
export const MAX_PARTITIONS = 12;
export { PARTITION_MAX_BYTES, PARTITION_MAX_FILES };

export interface PartitionPrDiffParams {
  readonly files: readonly DiffFileInput[];
  readonly patchesByPath?:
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
}

export interface DiffRiskInputFile {
  readonly filename: string;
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
  readonly summary: PartitionPrDiffSummary;
}

const PLUGIN_SHARED_COPY_RE = /^plugins\/[^/]+\/(.+)$/u;

function extractPatchBody(patchText: string): string | null {
  if (!patchText) return null;
  const hunkStart = patchText.indexOf("\n@@");
  if (hunkStart !== -1) return patchText.slice(hunkStart + 1);
  return patchText.startsWith("@@") ? patchText : null;
}

function deduplicateSyncedPluginCopies(
  files: readonly ClassifiedDiffFile[],
): readonly ClassifiedDiffFile[] {
  const canonicalByPath = new Map<
    string,
    { readonly file: ClassifiedDiffFile; readonly body: string }
  >();
  for (const file of files) {
    if (file.category !== "reviewable") continue;
    const body = extractPatchBody(file.patchText);
    if (body !== null) {
      canonicalByPath.set(file.filename, { file, body });
    }
  }
  if (canonicalByPath.size === 0) return files;

  return Object.freeze(
    files.map((file) => {
      if (file.category !== "reviewable") return file;
      const match = PLUGIN_SHARED_COPY_RE.exec(file.filename);
      if (!match?.[1]) return file;
      const canonical = canonicalByPath.get(match[1]);
      if (!canonical) return file;
      const body = extractPatchBody(file.patchText);
      if (
        body === null ||
        body !== canonical.body ||
        file.status !== canonical.file.status ||
        file.oldMode !== canonical.file.oldMode ||
        file.newMode !== canonical.file.newMode ||
        file.additions !== canonical.file.additions ||
        file.deletions !== canonical.file.deletions
      ) {
        return file;
      }
      return Object.freeze({
        ...file,
        category: "copy_unchanged" as const,
        oldFilename: canonical.file.filename,
      });
    }),
  );
}

function collectClassifiedFiles(
  files: readonly DiffFileInput[],
  patchesByPath: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): readonly ClassifiedDiffFile[] {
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
      additions,
      deletions,
      changes: raw.changes ?? additions + deletions,
      isBinary: Boolean(raw.isBinary),
      isSubmodule: Boolean(raw.isSubmodule),
      ...classified,
      patchText,
      patchBytes: patchText ? utf8ByteLength(patchText) : 0,
    });
  }
  return Object.freeze([...deduped.values()]);
}

function buildDedupedSummary(
  allFiles: readonly ClassifiedDiffFile[],
): DedupedSummary {
  return Object.freeze({
    pure_renames: Object.freeze(
      allFiles
        .filter((f) => f.category === "pure_rename")
        .map((f) => ({ filename: f.filename, old_filename: f.oldFilename })),
    ),
    copies_unchanged: Object.freeze(
      allFiles
        .filter((f) => f.category === "copy_unchanged")
        .map((f) => ({ filename: f.filename, old_filename: f.oldFilename })),
    ),
    generated_media: Object.freeze(
      allFiles
        .filter((f) => f.category === "generated_media")
        .map((f) => f.filename),
    ),
    binaries: Object.freeze(
      allFiles.filter((f) => f.category === "binary").map((f) => f.filename),
    ),
    submodules: Object.freeze(
      allFiles.filter((f) => f.category === "submodule").map((f) => f.filename),
    ),
  });
}

function buildRiskInputFiles(
  allFiles: readonly ClassifiedDiffFile[],
): readonly DiffRiskInputFile[] {
  return Object.freeze(
    allFiles.map((f) =>
      Object.freeze({
        filename: f.filename,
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
      .join("") ||
    "# No reviewable text diff lines (see manifest.json deduped_summary).\n";
  return Object.freeze([
    finalizePartition({
      index: 1,
      totalPartitions: 1,
      tier: 1,
      coverageMode: "full",
      partitionMode: "full",
      diffFile: "pr.diff",
      diffText,
      filesMeta: reviewable.map((f) => ({
        filename: f.filename,
        status: f.status,
        risk_tier: f.riskTier,
        additions: f.additions,
        deletions: f.deletions,
      })),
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
  readonly totalFiles: number;
  readonly reviewableFiles: number;
  readonly totalReviewableBytes: number;
}): PartitionPrDiffResult {
  return Object.freeze({
    tier: params.tier,
    coverageMode: params.coverageMode,
    partitions: params.partitions,
    dedupedSummary: params.dedupedSummary,
    riskInputFiles: params.riskInputFiles,
    summary: Object.freeze({
      totalFiles: params.totalFiles,
      reviewableFiles: params.reviewableFiles,
      totalReviewableBytes: params.totalReviewableBytes,
      partitionCount: params.partitions.length,
      tier: params.tier,
      coverageMode: params.coverageMode,
    }),
  });
}

function buildTier2Partitions(params: {
  readonly packed: ReturnType<typeof packPiecesIntoPartitions>;
  readonly dedupedSummary: DedupedSummary;
  readonly prMeta: PartitionPrMeta;
}): readonly FinalizedPartition[] {
  return Object.freeze(
    params.packed.map((partition, idx) =>
      finalizePartition({
        index: idx + 1,
        totalPartitions: params.packed.length,
        tier: 2,
        coverageMode: "partitioned",
        partitionMode: "full",
        diffFile: `partition-${String(idx + 1).padStart(2, "0")}.diff`,
        diffText: partition.pieces.map((p) => p.text).join(""),
        filesMeta: partition.pieces.map((p) => ({
          filename: p.filename,
          status: p.status,
          risk_tier: p.riskTier,
          part: p.partTotal > 1 ? `${p.partIndex}/${p.partTotal}` : undefined,
          line_start: p.lineStart,
          line_end: p.lineEnd,
        })),
        requiredFilesReviewed: [...partition.files],
        dedupedSummary: params.dedupedSummary,
        prMeta: params.prMeta,
      }),
    ),
  );
}

/** Build an adaptive 3-tier partition plan for a pull request diff. */
export function partitionPrDiff({
  files,
  patchesByPath = new Map<string, string>(),
  prNumber = 0,
  headSha = "",
  baseRef = "main",
  mergeBase = "",
  title = "",
  body = "",
  requireFullPatches = false,
}: PartitionPrDiffParams): PartitionPrDiffResult {
  const allFiles = deduplicateSyncedPluginCopies(
    collectClassifiedFiles(files, patchesByPath),
  );
  const reviewable = allFiles.filter((f) => f.category === "reviewable");
  if (requireFullPatches) {
    const scope =
      reviewable.length <= TIER2_MAX_FILES
        ? reviewable
        : reviewable.filter((f) => f.riskTier === "A");
    const missing = scope.find((f) => f.changes > 0 && !f.patchText);
    if (missing) {
      throw new Error(
        `missing unified diff patch for reviewable file '${missing.filename}'`,
      );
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
    totalFiles: allFiles.length,
    reviewableFiles: reviewable.length,
    totalReviewableBytes,
  };

  if (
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
    totalReviewableBytes <= TIER2_MAX_BYTES &&
    reviewable.length <= TIER2_MAX_FILES
  ) {
    const packed = packPiecesIntoPartitions(expandPieces(reviewable));
    if (packed.length <= MAX_PARTITIONS) {
      return buildPlanResponse({
        ...base,
        tier: 2,
        coverageMode: "partitioned",
        partitions: buildTier2Partitions({ packed, dedupedSummary, prMeta }),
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
      maxPartitions: MAX_PARTITIONS,
    }),
  });
}
