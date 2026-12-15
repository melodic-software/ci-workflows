/**
 * Pure TypeScript contracts for `verdict-reducer.ts`.
 * Zero Node builtins, zero I/O.
 */

import type { CodexCommentInput } from "./codex-comment-parser.ts";

export interface StageLegOutcomeInput {
  readonly leg: string;
  readonly result?: string | undefined;
  readonly failureClass?: string | undefined;
  readonly laneClass?: string | undefined;
  readonly handoff?: boolean | undefined;
  readonly handoffReason?: string | undefined;
}

export type CoverageMode = "full" | "sharded" | "risk-prioritized";

export interface ReviewFindingRecord {
  readonly severity?: unknown;
  readonly path?: unknown;
  readonly line?: unknown;
  readonly message?: unknown;
  readonly remediation?: unknown;
  readonly suggestion?: unknown;
}

export interface ShardReviewData {
  readonly head_sha?: unknown;
  readonly coverage_mode?: unknown;
  readonly files_reviewed?: readonly unknown[];
  readonly verdict?: unknown;
  readonly findings?: readonly ReviewFindingRecord[];
  readonly summary?: unknown;
}

export interface ShardVerdictEntry {
  readonly leg?: string | undefined;
  readonly data?: ShardReviewData | null | undefined;
}

export interface ShardContract {
  readonly shardId: string;
  readonly requiredFilesReviewed?: readonly string[] | undefined;
}

export interface IndexedShardContract extends ShardContract {
  readonly id: string;
}

export interface ValidateShardReviewParams {
  readonly lane: "code-review" | "security-review";
  readonly shard: ShardContract;
  readonly entry: ShardVerdictEntry | null | undefined;
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
}

export interface ShardValidationResult {
  readonly ok: boolean;
  readonly verdict: string;
  readonly reason: string;
  readonly findings: readonly ReviewFindingRecord[];
}

export interface SpecArtifactData {
  readonly head_sha?: unknown;
  readonly verdict?: unknown;
  readonly criteria_checked?: readonly {
    readonly status?: unknown;
    readonly exit_code?: unknown;
    readonly proof_command?: unknown;
  }[];
}

export interface CodexFallbackInput {
  readonly comments?: readonly CodexCommentInput[] | undefined;
  readonly expectedBotUserId?: number | undefined;
  readonly expectedBotLogin?: string | undefined;
  readonly codeClaudeDisabled?: boolean | undefined;
  readonly securityClaudeDisabled?: boolean | undefined;
  readonly codeLegOutcomes?: readonly StageLegOutcomeInput[] | undefined;
  readonly securityLegOutcomes?: readonly StageLegOutcomeInput[] | undefined;
  readonly codeShardFailureClasses?:
    | Readonly<Record<string, string | null>>
    | undefined;
  readonly securityShardFailureClasses?:
    | Readonly<Record<string, string | null>>
    | undefined;
}

export interface DegradationContextInput {
  readonly isSameRepo?: boolean | undefined;
  readonly factoryLanesOff?: boolean | undefined;
  readonly codeReviewDisabled?: boolean | undefined;
  readonly securityReviewDisabled?: boolean | undefined;
  readonly codeProviderDisabled?: boolean | undefined;
  readonly securityProviderDisabled?: boolean | undefined;
  readonly specProviderDisabled?: boolean | undefined;
  readonly codexProviderDisabled?: boolean | undefined;
  readonly specLegOutcomes?: readonly StageLegOutcomeInput[] | undefined;
}

export interface ReducePrPipelineVerdictsParams {
  readonly headSha: string;
  readonly ctxResult: string;
  readonly stage: string;
  readonly runCodeReview: boolean;
  readonly runSecurityReview: boolean;
  readonly runSpecVerify: boolean;
  readonly specEnabled: boolean;
  readonly specSkip: boolean;
  /** Effective `routing.stages.spec-verify.mode`; only `advisory` keeps a spec fail or hold out of the outcome. */
  readonly specMode?: string | undefined;
  readonly securitySkipReason?: string | undefined;
  readonly shards: readonly IndexedShardContract[];
  readonly expectedCoverageMode: CoverageMode;
  readonly codeVerdictsByShard?:
    | Readonly<Record<string, ShardVerdictEntry | null>>
    | undefined;
  readonly securityVerdictsByShard?:
    | Readonly<Record<string, ShardVerdictEntry | null>>
    | undefined;
  readonly specResult?: string | undefined;
  readonly specArtifactData?: SpecArtifactData | null | undefined;
  readonly dependabotTier?: string | undefined;
  readonly codexFallback?: CodexFallbackInput | undefined;
  readonly isSameRepo?: boolean | undefined;
  readonly degradation?: DegradationContextInput | undefined;
}

export interface ReducedFindingSummary {
  readonly lane: "security" | "code";
  readonly severity: string;
  readonly path: string;
  readonly line: number;
  readonly message: string;
  readonly action: string;
}

export interface ReducedPipelineVerdicts {
  readonly codeVerdict: string;
  readonly codeProvenance: string;
  readonly securityVerdict: string;
  readonly securityProvenance: string;
  readonly securitySkipReason: string;
  readonly specStatus: string;
  readonly specProvenance: string;
  readonly verifyHold: boolean;
  readonly pipelineOutcome: "fail" | "hold" | "pass";
  readonly shouldSetFailed: boolean;
  readonly failureReasons: string[];
  readonly holdReasons: string[];
  readonly degradedReasons: string[];
  readonly advisoryReasons: string[];
  readonly codeFindingsCount: number;
  readonly securityFindingsCount: number;
  readonly findingsSummary: ReducedFindingSummary[];
  readonly shardsEvaluated: number;
}
