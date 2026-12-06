/**
 * Pure 3-tier adaptive PR diff partitioner (`full` / `sharded` / `risk-prioritized`).
 * Enforces <=12 shards, <=150 KB and <=25 files per shard, and never falls back to `partial`.
 * Zero Node builtins, zero I/O.
 */

import { BYTES_PER_KB } from "../../shared/constants.mjs";
import { classifyDiffFile, type DiffFileInput } from "./diff-classify.ts";
import { utf8ByteLength } from "./diff-parser.ts";
import {
  buildStatSampledText,
  type ClassifiedDiffFile,
  type DedupedSummary,
  expandPieces,
  type FinalizedShard,
  finalizeShard,
  packPiecesIntoShards,
  SHARD_MAX_BYTES,
  SHARD_MAX_FILES,
  takeCompleteShards,
} from "./diff-summary.ts";

export const TIER1_MAX_BYTES = 150 * BYTES_PER_KB;
export const TIER1_MAX_FILES = 30;
export const TIER2_MAX_BYTES = 1800 * BYTES_PER_KB;
export const TIER2_MAX_FILES = 300;
export const MAX_SHARDS = 12;
export { SHARD_MAX_BYTES, SHARD_MAX_FILES };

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

export interface PartitionPrDiffResult {
  readonly tier: 1 | 2 | 3;
  readonly coverageMode: "full" | "sharded" | "risk-prioritized";
  readonly shards: readonly FinalizedShard[];
  readonly dedupedSummary: DedupedSummary;
  readonly riskInputFiles: readonly {
    readonly filename: string;
    readonly oldFilename?: string | null | undefined;
    readonly oldMode?: string | undefined;
    readonly newMode?: string | undefined;
    readonly isBinary?: boolean | undefined;
    readonly isSubmodule?: boolean | undefined;
    readonly additions: number;
    readonly deletions: number;
    readonly changes: number;
  }[];
  readonly summary: {
    readonly totalFiles: number;
    readonly reviewableFiles: number;
    readonly totalReviewableBytes: number;
    readonly shardCount: number;
    readonly tier: 1 | 2 | 3;
    readonly coverageMode: "full" | "sharded" | "risk-prioritized";
  };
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
  const getPatch = (p: string): string => {
    if (patchesByPath instanceof Map) {
      return patchesByPath.get(p) ?? "";
    }
    const record = patchesByPath as Readonly<Record<string, string>>;
    return record[p] ?? "";
  };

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

  const allFiles = [...deduped.values()];
  const reviewable = allFiles.filter((f) => f.category === "reviewable");
  if (requireFullPatches) {
    const mustHavePatch =
      reviewable.length <= TIER2_MAX_FILES
        ? reviewable
        : reviewable.filter((f) => f.riskTier === "A");
    const missingPatch = mustHavePatch.find(
      (f) => f.changes > 0 && !f.patchText,
    );
    if (missingPatch) {
      throw new Error(
        `missing unified diff patch for reviewable file '${missingPatch.filename}'`,
      );
    }
  }
  const dedupedSummary: DedupedSummary = {
    pure_renames: allFiles
      .filter((f) => f.category === "pure_rename")
      .map((f) => ({ filename: f.filename, old_filename: f.oldFilename })),
    copies_unchanged: allFiles
      .filter((f) => f.category === "copy_unchanged")
      .map((f) => ({ filename: f.filename, old_filename: f.oldFilename })),
    generated_or_media: allFiles
      .filter((f) => f.category === "generated_or_media")
      .map((f) => f.filename),
    binaries: allFiles
      .filter((f) => f.category === "binary")
      .map((f) => f.filename),
    submodules: allFiles
      .filter((f) => f.category === "submodule")
      .map((f) => f.filename),
  };
  const riskInputFiles = allFiles.map((f) => ({
    filename: f.filename,
    ...(f.oldFilename ? { oldFilename: f.oldFilename } : {}),
    ...(f.oldMode ? { oldMode: f.oldMode } : {}),
    ...(f.newMode ? { newMode: f.newMode } : {}),
    ...(f.isBinary ? { isBinary: true } : {}),
    ...(f.isSubmodule ? { isSubmodule: true } : {}),
    additions: f.additions,
    deletions: f.deletions,
    changes: f.changes,
  }));
  const prMeta = { prNumber, headSha, baseRef, mergeBase, title, body };
  const totalReviewableBytes = reviewable.reduce((s, f) => s + f.patchBytes, 0);

  if (
    totalReviewableBytes <= TIER1_MAX_BYTES &&
    reviewable.length <= TIER1_MAX_FILES
  ) {
    const diffText =
      reviewable
        .map((f) => f.patchText)
        .filter(Boolean)
        .join("") ||
      "# No reviewable text diff lines (see manifest.json deduped_summary).\n";
    const filesMeta = reviewable.map((f) => ({
      filename: f.filename,
      status: f.status,
      risk_tier: f.riskTier,
      additions: f.additions,
      deletions: f.deletions,
    }));
    const shards = [
      finalizeShard({
        index: 1,
        totalShards: 1,
        tier: 1,
        coverageMode: "full",
        shardMode: "full",
        diffFile: "pr.diff",
        diffText,
        filesMeta,
        requiredFilesReviewed: reviewable.map((f) => f.filename),
        dedupedSummary,
        prMeta,
      }),
    ];
    return {
      tier: 1,
      coverageMode: "full",
      shards,
      dedupedSummary,
      riskInputFiles,
      summary: {
        totalFiles: allFiles.length,
        reviewableFiles: reviewable.length,
        totalReviewableBytes,
        shardCount: 1,
        tier: 1,
        coverageMode: "full",
      },
    };
  }

  if (
    totalReviewableBytes <= TIER2_MAX_BYTES &&
    reviewable.length <= TIER2_MAX_FILES
  ) {
    const packed = packPiecesIntoShards(expandPieces(reviewable));
    if (packed.length <= MAX_SHARDS) {
      const shards = packed.map((s, idx) =>
        finalizeShard({
          index: idx + 1,
          totalShards: packed.length,
          tier: 2,
          coverageMode: "sharded",
          shardMode: "full",
          diffFile: `shard-${String(idx + 1).padStart(2, "0")}.diff`,
          diffText: s.pieces.map((p) => p.text).join(""),
          filesMeta: s.pieces.map((p) => ({
            filename: p.filename,
            status: p.status,
            risk_tier: p.riskTier,
            part: p.partTotal > 1 ? `${p.partIndex}/${p.partTotal}` : undefined,
            line_start: p.lineStart,
            line_end: p.lineEnd,
          })),
          requiredFilesReviewed: [...s.files],
          dedupedSummary,
          prMeta,
        }),
      );
      return {
        tier: 2,
        coverageMode: "sharded",
        shards,
        dedupedSummary,
        riskInputFiles,
        summary: {
          totalFiles: allFiles.length,
          reviewableFiles: reviewable.length,
          totalReviewableBytes,
          shardCount: shards.length,
          tier: 2,
          coverageMode: "sharded",
        },
      };
    }
  }

  const tierAFiles = reviewable.filter((f) => f.riskTier === "A");
  const tierBFiles = reviewable.filter((f) => f.riskTier === "B");
  const tierCFiles = reviewable.filter((f) => f.riskTier === "C");
  const resAInitial = takeCompleteShards(tierAFiles, MAX_SHARDS);
  const resBInitial = takeCompleteShards(
    tierBFiles,
    Math.max(0, MAX_SHARDS - resAInitial.kept.length),
  );
  const initialSummaryCount =
    resAInitial.overflow.length +
    resBInitial.overflow.length +
    tierCFiles.length;
  const maxFullShards =
    initialSummaryCount > 0 &&
    resAInitial.kept.length + resBInitial.kept.length >= MAX_SHARDS
      ? MAX_SHARDS - 1
      : MAX_SHARDS;

  const resA =
    maxFullShards === MAX_SHARDS
      ? resAInitial
      : takeCompleteShards(tierAFiles, maxFullShards);
  const resB =
    maxFullShards === MAX_SHARDS
      ? resBInitial
      : takeCompleteShards(
          tierBFiles,
          Math.max(0, maxFullShards - resA.kept.length),
        );
  const fullShardsRaw = [...resA.kept, ...resB.kept];
  const summaryPool = [...resA.overflow, ...resB.overflow, ...tierCFiles];
  const summarySlots = Math.max(1, MAX_SHARDS - fullShardsRaw.length);
  const summaryGroups: ClassifiedDiffFile[][] = [];
  if (summaryPool.length > 0) {
    const perSlot = Math.ceil(summaryPool.length / summarySlots);
    for (let i = 0; i < summaryPool.length; i += perSlot) {
      summaryGroups.push(summaryPool.slice(i, i + perSlot));
    }
  }

  const totalTier3Shards = fullShardsRaw.length + summaryGroups.length;
  const shards = [
    ...fullShardsRaw.map((s, idx) =>
      finalizeShard({
        index: idx + 1,
        totalShards: totalTier3Shards,
        tier: 3,
        coverageMode: "risk-prioritized",
        shardMode: "full",
        diffFile: `shard-${String(idx + 1).padStart(2, "0")}.diff`,
        diffText: s.pieces.map((p) => p.text).join(""),
        filesMeta: s.pieces.map((p) => ({
          filename: p.filename,
          status: p.status,
          risk_tier: p.riskTier,
          part: p.partTotal > 1 ? `${p.partIndex}/${p.partTotal}` : undefined,
        })),
        requiredFilesReviewed: [...s.files],
        dedupedSummary,
        prMeta,
      }),
    ),
    ...summaryGroups.map((grp, gIdx) => {
      const index = fullShardsRaw.length + gIdx + 1;
      const { text, sampledFiles } = buildStatSampledText(grp);
      return finalizeShard({
        index,
        totalShards: totalTier3Shards,
        tier: 3,
        coverageMode: "risk-prioritized",
        shardMode: "stat-sampled",
        diffFile: `shard-${String(index).padStart(2, "0")}.diff`,
        diffText: text,
        filesMeta: grp.slice(0, 500).map((f) => ({
          filename: f.filename,
          status: f.status,
          risk_tier: f.riskTier,
          additions: f.additions,
          deletions: f.deletions,
        })),
        requiredFilesReviewed: sampledFiles.slice(0, 500),
        dedupedSummary,
        prMeta,
      });
    }),
  ];

  return {
    tier: 3,
    coverageMode: "risk-prioritized",
    shards,
    dedupedSummary,
    riskInputFiles,
    summary: {
      totalFiles: allFiles.length,
      reviewableFiles: reviewable.length,
      totalReviewableBytes,
      shardCount: shards.length,
      tier: 3,
      coverageMode: "risk-prioritized",
    },
  };
}
