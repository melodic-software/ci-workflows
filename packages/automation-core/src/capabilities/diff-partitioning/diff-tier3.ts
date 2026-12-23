/**
 * Tier-3 risk-prioritized partition builder for `diff-partitioning`.
 * Zero Node builtins, zero I/O.
 */

import {
  buildStatSampledText,
  type ClassifiedDiffFile,
  type DedupedSummary,
  expandPieces,
  type FinalizedPartition,
  finalizePackedPartitions,
  finalizePartition,
  type PartitionPrMeta,
  packPiecesIntoPartitions,
  partitionDiffFileName,
  selectCompletePartitions,
  statFileMeta,
} from "./diff-summary.ts";

/** Build Tier-3 full Tier-A/B plus stat-sampled summary partitions (`<= maxPartitions`). */
export function buildTier3Partitions(params: {
  readonly reviewable: readonly ClassifiedDiffFile[];
  readonly dedupedSummary: DedupedSummary;
  readonly prMeta: PartitionPrMeta;
  readonly maxPartitions: number;
}): readonly FinalizedPartition[] {
  const { maxPartitions } = params;
  const tierAFiles = params.reviewable.filter((f) => f.riskTier === "A");
  const tierBFiles = params.reviewable.filter((f) => f.riskTier === "B");
  const tierCFiles = params.reviewable.filter((f) => f.riskTier === "C");
  const packedA = packPiecesIntoPartitions(expandPieces(tierAFiles));
  const packedB = packPiecesIntoPartitions(expandPieces(tierBFiles));
  const resAInit = selectCompletePartitions(tierAFiles, packedA, maxPartitions);
  const resBInit = selectCompletePartitions(
    tierBFiles,
    packedB,
    Math.max(0, maxPartitions - resAInit.kept.length),
  );
  const summaryCount =
    resAInit.overflow.length + resBInit.overflow.length + tierCFiles.length;
  const maxFull =
    summaryCount > 0 &&
    resAInit.kept.length + resBInit.kept.length >= maxPartitions
      ? maxPartitions - 1
      : maxPartitions;
  const resA =
    maxFull === maxPartitions
      ? resAInit
      : selectCompletePartitions(tierAFiles, packedA, maxFull);
  const resB =
    maxFull === maxPartitions
      ? resBInit
      : selectCompletePartitions(
          tierBFiles,
          packedB,
          Math.max(0, maxFull - resA.kept.length),
        );
  const fullRaw = [...resA.kept, ...resB.kept];
  const summaryPool = [...resA.overflow, ...resB.overflow, ...tierCFiles];
  const summarySlots = Math.max(1, maxPartitions - fullRaw.length);
  const summaryGroups: ClassifiedDiffFile[][] = [];
  if (summaryPool.length > 0) {
    const perSlot = Math.ceil(summaryPool.length / summarySlots);
    for (let i = 0; i < summaryPool.length; i += perSlot) {
      summaryGroups.push(summaryPool.slice(i, i + perSlot));
    }
  }
  const totalPartitions = fullRaw.length + summaryGroups.length;
  return Object.freeze([
    ...finalizePackedPartitions(fullRaw, {
      totalPartitions,
      tier: 3,
      coverageMode: "risk-prioritized",
      dedupedSummary: params.dedupedSummary,
      prMeta: params.prMeta,
    }),
    ...summaryGroups.map((grp, gIdx) => {
      const index = fullRaw.length + gIdx + 1;
      const { text, sampledFiles } = buildStatSampledText(grp);
      return finalizePartition({
        index,
        totalPartitions,
        tier: 3,
        coverageMode: "risk-prioritized",
        partitionMode: "stat-sampled",
        diffFile: partitionDiffFileName(index),
        diffText: text,
        filesMeta: grp.slice(0, 500).map(statFileMeta),
        requiredFilesReviewed: sampledFiles.slice(0, 500),
        dedupedSummary: params.dedupedSummary,
        prMeta: params.prMeta,
      });
    }),
  ]);
}
