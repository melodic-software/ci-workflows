export interface DependabotUpdateEntry {
  readonly dependencyName: string;
  readonly updateType: string;
  readonly packageEcosystem: string;
  readonly prevVersion: string;
  readonly newVersion: string;
}

export interface DependabotTierResult {
  readonly isDependabot: boolean;
  readonly tier: "not-dependabot" | "auto" | "review";
  readonly skipAiReview: boolean;
  readonly reasons: readonly string[];
  readonly updates: readonly DependabotUpdateEntry[];
  readonly protectedFiles: readonly string[];
}

export declare const DEPENDABOT_PROTECTED_PATH_PATTERNS: readonly RegExp[];

export declare function parseDependabotCommitMetadata(
  message: string | null | undefined,
  branch: string | null | undefined,
): readonly DependabotUpdateEntry[] | null;

export declare function findDependabotProtectedPaths(
  files: readonly {
    readonly filename?: string;
    readonly path?: string;
    readonly previousFilename?: string;
    readonly previous_filename?: string;
  }[],
  extraPrefixes?: readonly string[],
): string[];

export declare function classifyDependabotPr(input: {
  readonly repository: string;
  readonly pr: {
    readonly authorLogin?: string;
    readonly authorId?: number;
    readonly title?: string;
    readonly body?: string;
    readonly headSha?: string;
    readonly headRef?: string;
  };
  readonly commits?: readonly unknown[];
  readonly commitsTruncated?: boolean;
  readonly files?: readonly unknown[];
  readonly filesTruncated?: boolean;
  readonly policy?: unknown;
  readonly policyError?: string;
  readonly overrides?: {
    readonly autoTierEnabled?: boolean;
    readonly reviewOnlyDependencies?: readonly string[];
    readonly protectedPathPrefixes?: readonly string[];
  };
  readonly dependabotLogin?: string;
  readonly expectedDependabotId?: number;
  readonly expectedWebFlowId?: number;
}): DependabotTierResult;
