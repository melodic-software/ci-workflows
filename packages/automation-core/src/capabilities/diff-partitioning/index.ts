export {
  extractGeneratedBannerSource,
  type VerifyBannerOnlyCopyPairParams,
  verifyBannerOnlyCopyContent,
  verifyBannerOnlyCopyPair,
} from "./diff-banner.ts";
export {
  type CombinedDiffFile,
  classifyDiffFile,
  combineDiffNumstat,
  type DeduplicatePatchCopiesOptions,
  type DiffFileCategory,
  type DiffFileClassification,
  type DiffFileInput,
  type DiffRiskTier,
  deduplicateIdenticalPatchCopies,
  deduplicateSyncedPluginCopies,
  selectPathsForPatchFetch,
  TIER2_MAX_FILES_FOR_FETCH,
} from "./diff-classify.ts";
export {
  type GitNumstatEntry,
  type GitRawEntry,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  splitUnifiedDiffByFile,
  truncateUtf8ToBytes,
  utf8ByteLength,
} from "./diff-parser.ts";
export {
  type DiffRiskInputFile,
  MAX_PARTITIONS,
  PARTITION_MAX_BYTES,
  PARTITION_MAX_FILES,
  type PartitionPrDiffParams,
  type PartitionPrDiffResult,
  type PartitionPrDiffSummary,
  partitionPrDiff,
  TIER1_MAX_BYTES,
  TIER1_MAX_FILES,
  TIER2_MAX_BYTES,
  TIER2_MAX_FILES,
} from "./diff-partition.ts";
export { type EditedRename, splitEditedRenames } from "./diff-renames.ts";
export {
  buildStatSampledText,
  type ClassifiedDiffFile,
  type DedupedSummary,
  type DiffCoverageMode,
  type DiffPiece,
  expandPieces,
  type FinalizedPartition,
  type FinalizePartitionParams,
  finalizePartition,
  type PackedPartition,
  type PartitionFileMeta,
  type PartitionManifest,
  type PartitionPrMeta,
  packPiecesIntoPartitions,
  takeCompletePartitions,
} from "./diff-summary.ts";
export {
  type PatchChunk,
  splitPatchIntoLineBoundedChunks,
} from "./hunk-splitter.ts";
