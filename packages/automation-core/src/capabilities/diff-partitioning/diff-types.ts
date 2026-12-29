export type DiffRiskTier = "A" | "B" | "C";

export type DiffFileCategory =
  | "reviewable"
  | "pure_rename"
  | "copy_unchanged"
  | "generated_media"
  | "marked_vendored"
  | "skipped_path"
  | "binary"
  | "submodule";

export interface DiffFileInput {
  readonly filename: string;
  readonly oldFilename?: string | null | undefined;
  readonly status?: string | undefined;
  readonly oldMode?: string | undefined;
  readonly newMode?: string | undefined;
  readonly oldBlob?: string | undefined;
  readonly newBlob?: string | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly changes?: number | undefined;
  readonly isBinary?: boolean | undefined;
  readonly isSubmodule?: boolean | undefined;
  readonly isMarkedVendored?: boolean | undefined;
  readonly isSkippedPath?: boolean | undefined;
  readonly comesFromSkippedPath?: boolean | undefined;
  readonly isProtectedPath?: boolean | undefined;
}

export type DiffCoverageMode = "full" | "partitioned" | "risk-prioritized";

export interface DiffPiece {
  readonly filename: string;
  readonly riskTier: DiffRiskTier;
  readonly directoryGroup: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly text: string;
  readonly bytes: number;
  readonly partIndex: number;
  readonly partTotal: number;
  readonly truncated: boolean;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
}

export interface PackedPartition {
  readonly pieces: readonly DiffPiece[];
  readonly files: ReadonlySet<string>;
  readonly bytes: number;
  readonly dirs: ReadonlySet<string>;
}

export interface ClassifiedDiffFile {
  readonly filename: string;
  readonly oldFilename: string | null;
  readonly status: string;
  readonly oldMode?: string | undefined;
  readonly newMode?: string | undefined;
  readonly oldBlob?: string | undefined;
  readonly newBlob?: string | undefined;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
  readonly isBinary: boolean;
  readonly isSubmodule: boolean;
  readonly isSkippedPath?: boolean | undefined;
  readonly comesFromSkippedPath?: boolean | undefined;
  readonly isProtectedPath?: boolean | undefined;
  readonly riskTier: DiffRiskTier;
  readonly category: DiffFileCategory;
  readonly directoryGroup: string;
  readonly patchText: string;
  readonly patchBytes: number;
}

export interface DedupedSummary {
  readonly pure_renames: readonly {
    readonly filename: string;
    readonly old_filename: string | null;
  }[];
  readonly copies_unchanged: readonly {
    readonly filename: string;
    readonly old_filename: string | null;
  }[];
  readonly generated_media: readonly string[];
  readonly binaries: readonly string[];
  readonly submodules: readonly string[];
}

export interface PartitionPrMeta {
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly mergeBase: string;
  readonly title: string;
  readonly body: string;
}

export interface PartitionFileMeta {
  readonly filename: string;
  readonly status: string;
  readonly risk_tier: DiffRiskTier;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly part?: string | undefined;
  readonly line_start?: number | null | undefined;
  readonly line_end?: number | null | undefined;
}

export interface FinalizePartitionParams {
  readonly index: number;
  readonly totalPartitions: number;
  readonly tier: 1 | 2 | 3;
  readonly coverageMode: DiffCoverageMode;
  readonly partitionMode: "full" | "stat-sampled";
  readonly diffFile: string;
  readonly diffText: string;
  readonly filesMeta: readonly PartitionFileMeta[];
  readonly requiredFilesReviewed: readonly string[];
  readonly truncatedFiles?: readonly string[] | undefined;
  readonly dedupedSummary: DedupedSummary;
  readonly prMeta: PartitionPrMeta;
}

export interface PartitionManifest {
  readonly schema_version: 1;
  readonly partition_id: string;
  readonly partition_index: number;
  readonly partition_total: number;
  readonly tier: 1 | 2 | 3;
  readonly coverage_mode: DiffCoverageMode;
  readonly partition_mode: "full" | "stat-sampled";
  readonly diff_file: string;
  readonly pr_number: number;
  readonly head_sha: string;
  readonly base_ref: string;
  readonly merge_base: string;
  readonly files: readonly PartitionFileMeta[];
  readonly required_files_reviewed: readonly string[];
  readonly deduped_summary: DedupedSummary;
}

export interface FinalizedPartition {
  readonly id: string;
  readonly partitionId: string;
  readonly diffFile: string;
  readonly partitionMode: "full" | "stat-sampled";
  readonly diffText: string;
  readonly byteLength: number;
  readonly fileCount: number;
  readonly requiredFilesReviewed: readonly string[];
  readonly truncatedFiles: readonly string[];
  readonly manifest: PartitionManifest;
}
