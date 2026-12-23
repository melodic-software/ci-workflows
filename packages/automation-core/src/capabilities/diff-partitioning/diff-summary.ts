/**
 * Pure partition packer, hunk piece expander, finalizer, and Tier-3 `--stat` summary builder.
 * Zero Node builtins, zero I/O.
 */

import { BYTES_PER_KB } from "#shared/kernel/index.ts";
import { truncateUtf8ToBytes, utf8ByteLength } from "#shared/runtime/index.ts";

import type {
  ClassifiedDiffFile,
  DedupedSummary,
  DiffCoverageMode,
  DiffPiece,
  DiffRiskTier,
  FinalizedPartition,
  FinalizePartitionParams,
  PackedPartition,
  PartitionFileMeta,
  PartitionManifest,
  PartitionPrMeta,
} from "./diff-types.ts";
import { splitPatchIntoLineBoundedChunks } from "./hunk-splitter.ts";

export type {
  ClassifiedDiffFile,
  DedupedSummary,
  DiffCoverageMode,
  DiffPiece,
  FinalizedPartition,
  FinalizePartitionParams,
  PackedPartition,
  PartitionFileMeta,
  PartitionManifest,
  PartitionPrMeta,
};

export const PARTITION_MAX_BYTES = 150 * BYTES_PER_KB;
export const PARTITION_MAX_FILES = 25;

interface MutablePackedBucket {
  readonly pieces: DiffPiece[];
  readonly files: Set<string>;
  readonly dirs: Set<string>;
  bytes: number;
}

interface CompletePartitions {
  readonly kept: readonly PackedPartition[];
  readonly overflow: readonly ClassifiedDiffFile[];
}

/** Pack file-chunk pieces into partitions respecting byte & unique-file limits. */
export function packPiecesIntoPartitions(
  pieces: readonly DiffPiece[],
): readonly PackedPartition[] {
  const buckets: MutablePackedBucket[] = [];
  const tierOrder: Record<DiffRiskTier, number> = { A: 0, B: 1, C: 2 };
  const sorted = [...pieces].sort(
    (a, b) =>
      tierOrder[a.riskTier] - tierOrder[b.riskTier] ||
      a.directoryGroup.localeCompare(b.directoryGroup) ||
      a.filename.localeCompare(b.filename) ||
      a.partIndex - b.partIndex,
  );
  for (const piece of sorted) {
    const last = buckets[buckets.length - 1];
    const wouldAddFile = last ? !last.files.has(piece.filename) : true;
    if (
      last &&
      last.bytes + piece.bytes <= PARTITION_MAX_BYTES &&
      last.files.size + (wouldAddFile ? 1 : 0) <= PARTITION_MAX_FILES
    ) {
      last.pieces.push(piece);
      last.files.add(piece.filename);
      last.dirs.add(piece.directoryGroup);
      last.bytes += piece.bytes;
    } else {
      buckets.push({
        pieces: [piece],
        files: new Set([piece.filename]),
        dirs: new Set([piece.directoryGroup]),
        bytes: piece.bytes,
      });
    }
  }
  return Object.freeze(
    buckets.map((bucket) =>
      Object.freeze({
        pieces: Object.freeze(bucket.pieces),
        files: bucket.files,
        bytes: bucket.bytes,
        dirs: bucket.dirs,
      }),
    ),
  );
}

export function expandPieces(
  list: readonly ClassifiedDiffFile[],
): readonly DiffPiece[] {
  const out: DiffPiece[] = [];
  for (const f of list) {
    if (!f.patchText) continue;
    for (const c of splitPatchIntoLineBoundedChunks(
      f.patchText,
      PARTITION_MAX_BYTES - 256,
    )) {
      out.push(
        Object.freeze({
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
        }),
      );
    }
  }
  return Object.freeze(out);
}

/**
 * Pack `groupFiles` into at most `maxSlots` partitions, moving any partially
 * cut multi-chunk file cleanly into `overflow`.
 */
export function takeCompletePartitions(
  groupFiles: readonly ClassifiedDiffFile[],
  maxSlots: number,
): CompletePartitions {
  return selectCompletePartitions(
    groupFiles,
    packPiecesIntoPartitions(expandPieces(groupFiles)),
    maxSlots,
  );
}

/** `takeCompletePartitions` for a group whose pieces are already packed. */
export function selectCompletePartitions(
  groupFiles: readonly ClassifiedDiffFile[],
  packed: readonly PackedPartition[],
  maxSlots: number,
): CompletePartitions {
  const slots = Math.max(0, maxSlots);
  const candidate = packed.slice(0, slots);
  const cutFiles = new Set(packed.slice(slots).flatMap((p) => [...p.files]));
  const completeSet = new Set(
    candidate
      .flatMap((p) => [...p.files])
      .filter((filename) => !cutFiles.has(filename)),
  );
  const kept: PackedPartition[] = [];
  for (const partition of candidate) {
    const fp = partition.pieces.filter((p) => completeSet.has(p.filename));
    if (fp.length > 0) {
      kept.push(
        Object.freeze({
          pieces: Object.freeze(fp),
          files: new Set(fp.map((p) => p.filename)),
          dirs: new Set(fp.map((p) => p.directoryGroup)),
          bytes: fp.reduce((sum, p) => sum + p.bytes, 0),
        }),
      );
    }
  }
  return Object.freeze({
    kept: Object.freeze(kept),
    overflow: Object.freeze(
      groupFiles.filter((f) => !completeSet.has(f.filename)),
    ),
  });
}

function buildCompactedStatText(
  header: string,
  fileCount: number,
  statLines: readonly string[],
): string {
  const compactHeader = `${header}## File Stats (${fileCount} files, compacted)\n`;
  const budget = PARTITION_MAX_BYTES - utf8ByteLength(compactHeader) - 128;
  const kept: string[] = [];
  let used = 0;
  for (const line of statLines) {
    const b = utf8ByteLength(line) + 1;
    if (used + b > budget) break;
    kept.push(line);
    used += b;
  }
  const omitted = statLines.length - kept.length;
  return `${compactHeader}${kept.join("\n")}\n${omitted > 0 ? `... and ${omitted} more files (see manifest.json)\n` : ""}`;
}

function appendSampledHunks(
  text: string,
  files: readonly ClassifiedDiffFile[],
): { readonly text: string; readonly sampledFiles: readonly string[] } {
  const sampledFiles: string[] = [];
  const hunks = ["\n## Sampled Diff Hunks\n"];
  let usedBytes = utf8ByteLength(text) + utf8ByteLength(hunks[0] ?? "");
  for (const f of files) {
    if (!f.patchText || f.category !== "reviewable") continue;
    const sampleBudget = Math.min(4096, PARTITION_MAX_BYTES - usedBytes - 64);
    if (sampleBudget < 256) break;
    const sample = truncateUtf8ToBytes(f.patchText, sampleBudget);
    const suffix =
      sample.length < f.patchText.length ? "... [truncated sample]\n" : "";
    const block = `${sample}${sample.endsWith("\n") ? "" : "\n"}${suffix}`;
    const b = utf8ByteLength(block);
    if (usedBytes + b > PARTITION_MAX_BYTES) break;
    hunks.push(block);
    usedBytes += b;
    sampledFiles.push(f.filename);
  }
  const outText = sampledFiles.length > 0 ? `${text}${hunks.join("")}` : text;
  return Object.freeze({
    text: outText,
    sampledFiles: Object.freeze(sampledFiles),
  });
}

/** Build a `--stat` + sampled-hunk summary partition (`<= PARTITION_MAX_BYTES`). */
export function buildStatSampledText(files: readonly ClassifiedDiffFile[]): {
  readonly text: string;
  readonly sampledFiles: readonly string[];
} {
  const header =
    "# Risk-Prioritized Summary Partition (stat + sampled hunks)\n\n";
  const statLines = files.map(
    (f) =>
      `- ${f.filename} | +${f.additions} -${f.deletions} | ${f.status} | tier=${f.riskTier} (${f.category})`,
  );
  const text = `${header}## File Stats (${files.length} files)\n${statLines.join("\n")}\n`;
  if (utf8ByteLength(text) > PARTITION_MAX_BYTES - 256) {
    return Object.freeze({
      text: buildCompactedStatText(header, files.length, statLines),
      sampledFiles: Object.freeze([]),
    });
  }
  return appendSampledHunks(text, files);
}

export function partitionDiffFileName(index: number): string {
  return `partition-${String(index).padStart(2, "0")}.diff`;
}

export function statFileMeta(file: ClassifiedDiffFile): PartitionFileMeta {
  return {
    filename: file.filename,
    status: file.status,
    risk_tier: file.riskTier,
    additions: file.additions,
    deletions: file.deletions,
  };
}

/** Finalize packed full-diff partitions; only Tier 2 manifests carry line ranges. */
export function finalizePackedPartitions(
  packed: readonly PackedPartition[],
  shared: Pick<
    FinalizePartitionParams,
    "totalPartitions" | "tier" | "coverageMode" | "dedupedSummary" | "prMeta"
  >,
): readonly FinalizedPartition[] {
  return Object.freeze(
    packed.map((partition, idx) =>
      finalizePartition({
        ...shared,
        index: idx + 1,
        partitionMode: "full",
        diffFile: partitionDiffFileName(idx + 1),
        diffText: partition.pieces.map((p) => p.text).join(""),
        filesMeta: partition.pieces.map((p) => ({
          filename: p.filename,
          status: p.status,
          risk_tier: p.riskTier,
          part: p.partTotal > 1 ? `${p.partIndex}/${p.partTotal}` : undefined,
          ...(shared.tier === 2
            ? { line_start: p.lineStart, line_end: p.lineEnd }
            : {}),
        })),
        requiredFilesReviewed: [...partition.files],
      }),
    ),
  );
}

/** Format a finalized partition object and manifest payload. */
export function finalizePartition({
  index,
  totalPartitions,
  tier,
  coverageMode,
  partitionMode,
  diffFile,
  diffText,
  filesMeta,
  requiredFilesReviewed,
  dedupedSummary,
  prMeta,
}: FinalizePartitionParams): FinalizedPartition {
  const id = String(index).padStart(2, "0");
  const partitionId = `partition-${id}`;
  const uniqueFiles = [...new Set(filesMeta.map((f) => f.filename))];
  const frozenReviewed = Object.freeze([...requiredFilesReviewed]);
  return Object.freeze({
    id,
    partitionId,
    diffFile,
    partitionMode,
    diffText,
    byteLength: utf8ByteLength(diffText),
    fileCount: uniqueFiles.length,
    requiredFilesReviewed: frozenReviewed,
    manifest: Object.freeze({
      schema_version: 1 as const,
      partition_id: partitionId,
      partition_index: index,
      partition_total: totalPartitions,
      tier,
      coverage_mode: coverageMode,
      partition_mode: partitionMode,
      diff_file: diffFile,
      pr_number: prMeta.prNumber,
      head_sha: prMeta.headSha,
      base_ref: prMeta.baseRef,
      merge_base: prMeta.mergeBase,
      files: Object.freeze(filesMeta),
      required_files_reviewed: frozenReviewed,
      deduped_summary: dedupedSummary,
    }),
  });
}
