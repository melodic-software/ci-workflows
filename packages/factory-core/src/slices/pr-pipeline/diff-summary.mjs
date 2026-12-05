/**
 * Pure shard packer, hunk piece expander, finalizer, and Tier-3 `--stat` summary builder.
 * Zero Node builtins, zero I/O.
 */

import { BYTES_PER_KB } from "../../shared/constants.mjs";
import { computeDynamicMaxTurns } from "./diff-classify.mjs";
import { truncateUtf8ToBytes, utf8ByteLength } from "./diff-parser.mjs";
import { splitPatchIntoLineBoundedChunks } from "./hunk-splitter.mjs";

export const SHARD_MAX_BYTES = 150 * BYTES_PER_KB;
export const SHARD_MAX_FILES = 25;

/**
 * @typedef {{
 *   readonly filename: string;
 *   readonly riskTier: "A" | "B" | "C";
 *   readonly directoryGroup: string;
 *   readonly status: string;
 *   readonly additions: number;
 *   readonly deletions: number;
 *   readonly text: string;
 *   readonly bytes: number;
 *   readonly partIndex: number;
 *   readonly partTotal: number;
 *   readonly lineStart: number | null;
 *   readonly lineEnd: number | null;
 * }} DiffPiece
 */

/**
 * @typedef {{
 *   pieces: DiffPiece[];
 *   files: Set<string>;
 *   bytes: number;
 *   dirs: Set<string>;
 * }} PackedShard
 */

/**
 * Pack file-chunk pieces into shards respecting byte & unique-file limits.
 * @param {readonly DiffPiece[]} pieces
 * @returns {PackedShard[]}
 */
export function packPiecesIntoShards(pieces) {
  /** @type {PackedShard[]} */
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

/** @param {readonly any[]} list @returns {DiffPiece[]} */
export function expandPieces(list) {
  /** @type {DiffPiece[]} */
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
 * Pack `groupFiles` into at most `maxSlots` shards, moving any partially
 * cut multi-chunk file cleanly into `overflow`.
 * @param {readonly any[]} groupFiles
 * @param {number} maxSlots
 * @returns {{ readonly kept: PackedShard[]; readonly overflow: any[] }}
 */
export function takeCompleteShards(groupFiles, maxSlots) {
  const pieces = expandPieces(groupFiles);
  /** @type {Map<string, number>} */
  const totalByFile = new Map();
  for (const p of pieces) {
    totalByFile.set(p.filename, (totalByFile.get(p.filename) ?? 0) + 1);
  }
  const candidate = packPiecesIntoShards(pieces).slice(
    0,
    Math.max(0, maxSlots),
  );
  /** @type {Map<string, number>} */
  const takenByFile = new Map();
  for (const s of candidate) {
    for (const p of s.pieces) {
      takenByFile.set(p.filename, (takenByFile.get(p.filename) ?? 0) + 1);
    }
  }
  const completeSet = new Set(
    groupFiles
      .filter((f) => {
        const total = totalByFile.get(f.filename) ?? 0;
        return total > 0 && (takenByFile.get(f.filename) ?? 0) === total;
      })
      .map((f) => f.filename),
  );
  /** @type {PackedShard[]} */
  const kept = [];
  for (const s of candidate) {
    const fp = s.pieces.filter((p) => completeSet.has(p.filename));
    if (fp.length > 0) {
      kept.push({
        pieces: fp,
        files: new Set(fp.map((p) => p.filename)),
        dirs: new Set(fp.map((p) => p.directoryGroup)),
        bytes: fp.reduce((sum, p) => sum + p.bytes, 0),
      });
    }
  }
  return {
    kept,
    overflow: groupFiles.filter((f) => !completeSet.has(f.filename)),
  };
}

/**
 * Build a `--stat` + sampled-hunk summary shard (<= SHARD_MAX_BYTES).
 * @param {readonly any[]} files
 */
export function buildStatSampledText(files) {
  const header = "# Risk-Prioritized Summary Shard (stat + sampled hunks)\n\n";
  const statLines = files.map(
    (f) =>
      `- ${f.filename} | +${f.additions} -${f.deletions} | ${f.status} | tier=${f.riskTier} (${f.category})`,
  );
  let text = `${header}## File Stats (${files.length} files)\n${statLines.join("\n")}\n`;
  if (utf8ByteLength(text) > SHARD_MAX_BYTES - 256) {
    const compactHeader = `${header}## File Stats (${files.length} files, compacted)\n`;
    const budget = SHARD_MAX_BYTES - utf8ByteLength(compactHeader) - 128;
    const kept = [];
    let used = 0;
    for (const line of statLines) {
      const b = utf8ByteLength(line) + 1;
      if (used + b > budget) break;
      kept.push(line);
      used += b;
    }
    const omitted = statLines.length - kept.length;
    text = `${compactHeader}${kept.join("\n")}\n${omitted > 0 ? `... and ${omitted} more files (see manifest.json)\n` : ""}`;
    return { text, sampledFiles: /** @type {string[]} */ ([]) };
  }

  const sampledFiles = /** @type {string[]} */ ([]);
  const hunks = ["\n## Sampled Diff Hunks\n"];
  let usedBytes = utf8ByteLength(text) + utf8ByteLength(hunks[0] ?? "");
  for (const f of files) {
    if (!f.patchText || f.category !== "reviewable") continue;
    const sampleBudget = Math.min(4096, SHARD_MAX_BYTES - usedBytes - 64);
    if (sampleBudget < 256) break;
    const sample = truncateUtf8ToBytes(f.patchText, sampleBudget);
    const block = `${sample}${sample.endsWith("\n") ? "" : "\n"}${sample.length < f.patchText.length ? "... [truncated sample]\n" : ""}`;
    const b = utf8ByteLength(block);
    if (usedBytes + b > SHARD_MAX_BYTES) break;
    hunks.push(block);
    usedBytes += b;
    sampledFiles.push(f.filename);
  }
  if (sampledFiles.length > 0) text += hunks.join("");
  return { text, sampledFiles };
}

/**
 * Format a finalized shard object + manifest.json payload.
 * @param {{
 *   readonly index: number;
 *   readonly totalShards: number;
 *   readonly tier: 1 | 2 | 3;
 *   readonly coverageMode: "full" | "sharded" | "risk-prioritized";
 *   readonly shardMode: "full" | "stat-sampled";
 *   readonly diffFile: string;
 *   readonly diffText: string;
 *   readonly filesMeta: readonly any[];
 *   readonly requiredFilesReviewed: readonly string[];
 *   readonly dedupedSummary: any;
 *   readonly prMeta: any;
 * }} params
 */
export function finalizeShard({
  index,
  totalShards,
  tier,
  coverageMode,
  shardMode,
  diffFile,
  diffText,
  filesMeta,
  requiredFilesReviewed,
  dedupedSummary,
  prMeta,
}) {
  const id = String(index).padStart(2, "0");
  const shardId = `shard-${id}`;
  const uniqueFiles = [...new Set(filesMeta.map((f) => f.filename))];
  const maxTurns = computeDynamicMaxTurns(
    shardMode === "stat-sampled"
      ? Math.max(uniqueFiles.length, 15)
      : uniqueFiles.length,
  );
  return {
    id,
    shardId,
    diffFile,
    shardMode,
    diffText,
    byteLength: utf8ByteLength(diffText),
    fileCount: uniqueFiles.length,
    requiredFilesReviewed: [...requiredFilesReviewed],
    maxTurns,
    manifest: {
      schema_version: 1,
      shard_id: shardId,
      shard_index: index,
      shard_total: totalShards,
      tier,
      coverage_mode: coverageMode,
      shard_mode: shardMode,
      diff_file: diffFile,
      pr_number: prMeta.prNumber,
      head_sha: prMeta.headSha,
      base_ref: prMeta.baseRef,
      merge_base: prMeta.mergeBase,
      files: filesMeta,
      required_files_reviewed: requiredFilesReviewed,
      deduped_summary: dedupedSummary,
    },
  };
}
