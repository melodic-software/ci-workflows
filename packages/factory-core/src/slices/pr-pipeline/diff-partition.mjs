/**
 * Pure 3-tier adaptive PR diff partitioner (`full` / `sharded` / `risk-prioritized`).
 * Enforces <=12 shards, <=150 KB and <=25 files per shard, and never falls back to `partial`.
 * Zero Node builtins, zero I/O.
 */

import { classifyDiffFile } from "./diff-classify.mjs";
import { utf8ByteLength } from "./diff-parser.mjs";
import {
  buildStatSampledText,
  finalizeShard,
  SHARD_MAX_BYTES,
  SHARD_MAX_FILES,
} from "./diff-summary.mjs";
import { splitPatchIntoLineBoundedChunks } from "./hunk-splitter.mjs";

export const TIER1_MAX_BYTES = 150 * 1024;
export const TIER1_MAX_FILES = 30;
export const TIER2_MAX_BYTES = 1800 * 1024;
export const TIER2_MAX_FILES = 300;
export const MAX_SHARDS = 12;
export { SHARD_MAX_BYTES, SHARD_MAX_FILES };

/**
 * Pack file-chunk pieces into shards respecting byte & unique-file limits.
 * @param {readonly { filename: string; riskTier: "A" | "B" | "C"; directoryGroup: string; status: string; additions: number; deletions: number; text: string; bytes: number; partIndex: number; partTotal: number; lineStart: number | null; lineEnd: number | null }[]} pieces
 */
function packPiecesIntoShards(pieces) {
  /** @type {{ pieces: any[]; files: Set<string>; bytes: number; dirs: Set<string> }[]} */
  const shards = [];
  const tierOrder = { A: 0, B: 1, C: 2 };
  const sorted = [...pieces].sort((a, b) => {
    if (tierOrder[a.riskTier] !== tierOrder[b.riskTier]) {
      return tierOrder[a.riskTier] - tierOrder[b.riskTier];
    }
    if (a.directoryGroup !== b.directoryGroup) {
      return a.directoryGroup.localeCompare(b.directoryGroup);
    }
    if (a.filename !== b.filename) return a.filename.localeCompare(b.filename);
    return a.partIndex - b.partIndex;
  });

  for (const piece of sorted) {
    const last = shards[shards.length - 1];
    const wouldAddFile = last ? !last.files.has(piece.filename) : true;
    if (
      last &&
      last.bytes + piece.bytes <= SHARD_MAX_BYTES &&
      last.files.size + (wouldAddFile ? 1 : 0) <= SHARD_MAX_FILES
    ) {
      last.pieces.push(piece);
      last.files.add(piece.filename);
      last.dirs.add(piece.directoryGroup);
      last.bytes += piece.bytes;
    } else {
      shards.push({
        pieces: [piece],
        files: new Set([piece.filename]),
        dirs: new Set([piece.directoryGroup]),
        bytes: piece.bytes,
      });
    }
  }
  return shards;
}

/** @param {readonly any[]} list */
function expandPieces(list) {
  const out = [];
  for (const f of list) {
    if (!f.patchText) continue;
    const chunks = splitPatchIntoLineBoundedChunks(
      f.patchText,
      SHARD_MAX_BYTES - 256,
    );
    for (const c of chunks) {
      out.push({
        filename: f.filename,
        riskTier: f.riskTier,
        directoryGroup: f.directoryGroup,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        text: c.text,
        bytes: utf8ByteLength(c.text),
        partIndex: c.partIndex,
        partTotal: c.partTotal,
        lineStart: c.lineStart,
        lineEnd: c.lineEnd,
      });
    }
  }
  return out;
}

/**
 * Build an adaptive 3-tier partition plan for a pull request diff.
 * @param {{
 *   readonly files: readonly any[];
 *   readonly patchesByPath?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
 *   readonly prNumber?: number;
 *   readonly headSha?: string;
 *   readonly baseRef?: string;
 *   readonly mergeBase?: string;
 *   readonly title?: string;
 *   readonly body?: string;
 * }} params
 */
export function partitionPrDiff({
  files,
  patchesByPath = new Map(),
  prNumber = 0,
  headSha = "",
  baseRef = "main",
  mergeBase = "",
  title = "",
  body = "",
}) {
  const getPatch = (/** @type {string} */ p) =>
    patchesByPath instanceof Map
      ? (patchesByPath.get(p) ?? "")
      : (patchesByPath[p] ?? "");

  /** @type {Map<string, any>} */
  const deduped = new Map();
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
  const dedupedSummary = {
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
      tier: /** @type {const} */ (1),
      coverageMode: /** @type {const} */ ("full"),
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
        tier: /** @type {const} */ (2),
        coverageMode: /** @type {const} */ ("sharded"),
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
  const hasLowerPriority =
    tierBFiles.length > 0 ||
    tierCFiles.length > 0 ||
    dedupedSummary.generated_or_media.length > 0;
  const maxFullShards = hasLowerPriority ? MAX_SHARDS - 1 : MAX_SHARDS;

  const fullShardsRaw = /** @type {any[]} */ ([]);
  const overflowForSummary = /** @type {any[]} */ ([]);
  for (const s of packPiecesIntoShards(expandPieces(tierAFiles))) {
    if (fullShardsRaw.length < maxFullShards) {
      fullShardsRaw.push(s);
    } else {
      for (const fn of s.files) {
        const fObj = tierAFiles.find((x) => x.filename === fn);
        if (fObj && !overflowForSummary.includes(fObj)) {
          overflowForSummary.push(fObj);
        }
      }
    }
  }
  const includedB = new Set();
  for (const s of packPiecesIntoShards(expandPieces(tierBFiles))) {
    if (fullShardsRaw.length < maxFullShards) {
      fullShardsRaw.push(s);
      for (const fn of s.files) includedB.add(fn);
    }
  }
  for (const f of tierBFiles) {
    if (!includedB.has(f.filename)) overflowForSummary.push(f);
  }

  const summaryPool = [...overflowForSummary, ...tierCFiles];
  const summarySlots = Math.max(1, MAX_SHARDS - fullShardsRaw.length);
  const summaryGroups = /** @type {any[][]} */ ([]);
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
    tier: /** @type {const} */ (3),
    coverageMode: /** @type {const} */ ("risk-prioritized"),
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
