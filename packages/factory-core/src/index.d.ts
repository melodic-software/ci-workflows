export * from "./shared/conwip.js";
export * from "./shared/github-bots.js";
export type * from "./shared/policy-types.js";
export * from "./shared/pr-template.js";
export * from "./shared/result.js";
export * from "./shared/scope-filter.js";
export {
  DEFAULT_TRUSTED_ORG_ASSOCIATIONS,
  DEFAULT_TRUSTED_ORG_BOTS,
  isTrustedOrgActor,
  type TrustedOrgActorDecision,
  type TrustedOrgActorInput,
} from "./shared/trusted-actors.js";
export type * from "./shared/types.js";
export * from "./shared/utf8.js";
export * from "./slices/adapters/index.js";
export * from "./slices/auto-merge/auto-merge.js";
export * from "./slices/auto-merge/auto-merge-graphql.js";
export * from "./slices/checks/cant-fail-scanner.js";
export * from "./slices/checks/checks-summary.js";
export * from "./slices/checks/quality-ratchet-scanners.js";
export * from "./slices/checks/ratchet-scanners.js";
export * from "./slices/checks/ratchets.js";
export * from "./slices/checks/static-analysis-parsers.js";
export * from "./slices/checks/static-analysis-ratchets.js";
export * from "./slices/config/index.js";
export * from "./slices/dependabot-tier/dependabot-tier.js";
export * from "./slices/diff-partition/diff-classify.js";
export * from "./slices/diff-partition/diff-parser.js";
export * from "./slices/diff-partition/diff-partition.js";
export * from "./slices/diff-partition/hunk-splitter.js";
export * from "./slices/dossier/dossier-comment.js";
export * from "./slices/dossier/dossier-state-machine.js";
export * from "./slices/dossier/verify-existing-fix.js";
export * from "./slices/external-reviewers/bugbot-triage.js";
export * from "./slices/intake/intake-lifecycle.js";
export * from "./slices/intake/intake-policy.js";
export * from "./slices/intake/intake-precheck.js";
export * from "./slices/observability/kpi-rollup.js";
export * from "./slices/observability/ndjson-renderer.js";
export * from "./slices/observability/otel-telemetry.js";
export * from "./slices/observability/otlp-exporter.js";
export * from "./slices/observability/step-summary-renderer.js";
export * from "./slices/pr-pipeline/codex-fallback.js";
export * from "./slices/pr-pipeline/codex-fallback-wait.js";
export * from "./slices/pr-pipeline/merge-risk.js";
export * from "./slices/pr-pipeline/pr-readiness.js";
export * from "./slices/pr-pipeline/soundness-guards.js";
export * from "./slices/pr-pipeline/stage-dag.js";
export * from "./slices/pr-pipeline/stage-pipeline.js";
export * from "./slices/pr-pipeline/verdict-reducer.js";
export * from "./slices/sweep/findings-buffer.js";
export * from "./slices/sweep/simplify-cadence.js";
export * from "./slices/unblock/unblock.js";
export * from "./slices/unblock/unblock-helpers.js";
export * from "./slices/work/wip-slots.js";
export {
  type RawIssueCommentActor,
  type RawIssueCommentInput,
  type SanitizeWorkCommentOptions,
  type SelectWorkCommentsOptions,
  type SelectWorkCommentsResult,
  sanitizeWorkCommentBody,
  selectTrustedWorkComments,
  type WorkContextComment,
} from "./slices/work/work-context-comments.js";

import type {
  PaginatedPullCommits,
  PaginatedPullFiles,
  PullCommitsCursorResult,
  PullCommitsPageResult,
  PullFilesPageResult,
  RateLimitDelay,
  RetrySuccess,
} from "./shared/policy-types.js";

import type {
  CheckRunIR,
  CheckState,
  PrSnapshotIR,
  Result,
  ReviewDecision,
  ReviewThreadIR,
} from "./shared/types.js";

export declare function createCheckRunIR(check: CheckRunIR): CheckRunIR;
export declare function createReviewThreadIR(
  thread: ReviewThreadIR,
): ReviewThreadIR;
export declare function createPrSnapshotIR(
  snapshot: PrSnapshotIR,
): PrSnapshotIR;

export declare const OWNER_GATE_NAMES: ReadonlySet<string>;
export declare class BoundaryParseError extends Error {
  constructor(message: string);
}
export declare function normalizeCheckState(
  rawStatus: unknown,
  rawConclusion: unknown,
): CheckState;
export declare function parseReviewDecision(raw: unknown): ReviewDecision;
export declare function parseGitHubPrSnapshot(raw: unknown): PrSnapshotIR;

export declare const GITHUB_PR_FILES_CAP: 3000;
export declare const GITHUB_PR_COMMITS_REST_CAP: 250;
export declare function parseNextLink(
  linkHeader: string | null | undefined,
): string | null;
export declare function paginatePullFiles(options: {
  readonly fetchPage: (params: {
    readonly page: number;
    readonly perPage: number;
    readonly nextUrl: string | null;
  }) => Promise<PullFilesPageResult>;
  readonly perPage?: number;
  readonly maxFiles?: number;
  readonly expectedTotalFiles?: number;
}): Promise<PaginatedPullFiles>;
export declare function paginatePullCommits(options: {
  readonly fetchPage?: (params: {
    readonly page: number;
    readonly perPage: number;
    readonly nextUrl: string | null;
  }) => Promise<PullCommitsPageResult>;
  readonly fetchCursorPage?: (
    afterCursor: string | null,
  ) => Promise<PullCommitsCursorResult>;
  readonly perPage?: number;
  readonly restCap?: number;
  readonly expectedTotalCommits?: number;
}): Promise<PaginatedPullCommits>;

export declare const DEFAULT_MAX_RETRIES: 3;
export declare const DEFAULT_BASE_DELAY_MS: 1000;
export declare const DEFAULT_MAX_RETRY_DELAY_MS: 60000;
export declare function isRetryableResponse(
  status: number | undefined,
  headers?: Readonly<Record<string, string | undefined>>,
): boolean;
export declare function parseRateLimitDelayMs(
  headers: Readonly<Record<string, string | undefined>> | undefined,
  options: {
    readonly attempt: number;
    readonly nowMs?: number;
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
  },
): RateLimitDelay;
export declare function withBoundedRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options?: {
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
  },
): Promise<Result<RetrySuccess<T>>>;
