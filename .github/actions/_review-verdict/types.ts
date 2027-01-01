import type { ExecFileSyncOptionsWithBufferEncoding } from "node:child_process";

import type {
  PriorArtifactRecord,
  PriorCheckRunRecord,
  PriorWorkflowJobRecord,
  ReviewStatePayload,
  ReviewStateStageSnapshot,
} from "#automation-core/capabilities/pull-request-review";
import type { ReviewResult, ReviewStatusRecord } from "#automation-core/code-hosting";
import type { PrSnapshotIR } from "#automation-core/types";

import type {
  ChangedFile,
  PullComment,
  PullCommit,
  PullRequest,
  RepositoryRef,
  ReviewRun,
} from "../automerge-dependabot/types.ts";
import type { Job, WorkflowRun } from "../check-trusted-trigger/types.ts";

export type Exec = Pick<ExecFileSyncOptionsWithBufferEncoding, "env" | "stdio">;
export type QueueNode = { position: number; pullRequest: Pick<PullRequest, "number"> };
export type GraphAnswer = {
  errors?: { message?: string | undefined }[];
  data?: {
    repository?: {
      mergeQueue?: { entries?: { totalCount?: number; nodes?: unknown[] } };
      pullRequest?: Partial<Pick<PrSnapshotIR, "state" | "isInMergeQueue">>;
    } | null;
  };
};
export type PullQuery = Partial<Record<keyof RepositoryRef, string | undefined>> & {
  prNumber: number;
};
export type MergeRef = { branch: string; ownPr: number };

export type Stage = Partial<ReviewStateStageSnapshot>;
export type ReviewFile = Omit<Partial<ReviewStatePayload>, "code_review" | "security_review"> & {
  code_review?: Stage;
  security_review?: Stage;
};
export type HeldBinding = Partial<Omit<ExpectedReview, "run" | "isDependabot">> & {
  mergeBase: unknown;
  mergeBaseTree: string | undefined;
  partitionIds: readonly string[];
};
export type HeldEvidence = { commentDigest?: string; runId?: number };
export type CommitReviewRequest = {
  get: (route: string) => Promise<ReviewStatusRecord[]>;
  repository: string;
  sha: string;
};
export type CommitReview =
  { isReadable: true; result: ReviewResult | undefined } | { isReadable: false; result: undefined };
export type Attempt = Pick<ReviewRun, "id" | "run_attempt">;
export type PullHead = { prNumber: number; headSha: string };
export type ExpectedReview = PullHead & {
  run: Attempt;
  repository: string;
  baseRef: string;
  isDependabot?: boolean | undefined;
};

export type ReviewCheck = PriorCheckRunRecord &
  PriorWorkflowJobRecord & {
    id: number;
    started_at?: string | null;
    completed_at?: string | null;
    steps?: Job[];
  };
export type Artifact = {
  [K in keyof PriorArtifactRecord]-?: NonNullable<PriorArtifactRecord[K]>;
} & { workflow_run?: Pick<ReviewRun, "id"> };
export type Comment = Partial<PullComment> & { id?: number; updated_at?: string };
export type ExemptPull = Partial<Pick<PullRequest, "head" | "user">> & {
  created_at?: string;
  commits?: number;
  changed_files?: number;
};
type Fields = { jobs: ReviewCheck[]; artifacts: Artifact[]; workflow_runs: WorkflowRun[] };
export type ReviewItem = Comment & Partial<PullCommit & ChangedFile>;
export type RestPage = Partial<Fields> & ExemptPull;
export type RestResponse =
  RestPage | ((RestPage | ReviewItem[])[] & Partial<Record<keyof RestPage, never>>);
export type FlattenFieldPages = <Key extends keyof Fields>(
  pages: RestResponse,
  field: Key,
) => Fields[Key][number][];
export type Rest = (endpoint: string, options?: { paginate?: boolean }) => RestResponse;
export type ReadFile = (repo: string, artifactId: number, memberName: string) => string;
export interface Gh {
  rest: Rest;
  fetchArtifactFile: ReadFile;
}
export interface MergeGroupReader {
  queryPullRequestState: (query: PullQuery) => GraphAnswer;
}
export type Review = PullHead & {
  gh: Gh;
  repository: string;
  headRef: string;
  reviewedSince: string;
  baseRef: string;
  humans: readonly (number | undefined)[];
  isDependabot: boolean;
};
export type Proof = {
  gh: Gh;
  repository: string | undefined;
  pull: Pick<PrSnapshotIR, "number" | "headSha"> & {
    headRef: string;
    headRepo: string | undefined;
    createdAt: string;
  };
  baseRef: string;
  trustedActorsFile: string | undefined;
  isDependabot: boolean;
};

export type ActorFile = { actors?: { kind?: string; id?: number }[] };
export type CheckReader = (name: string) => ReviewCheck | null;
export type CreateCheckReader = (
  review: Pick<Review, "gh" | "repository">,
  run: WorkflowRun,
) => CheckReader;
export type MarkFailure = <Args extends unknown[], Value>(
  read: (...args: Args) => Value,
) => (...args: Args) => Value;

type Run = { run: WorkflowRun };
export type PossibleReview = Run & { artifacts: Artifact[]; prNumber: number };
export type RunOrder = (run: WorkflowRun, other: WorkflowRun) => boolean;
export type Published = (run: WorkflowRun, check: ReviewCheck | null) => boolean;
export type RunReaders = {
  latestCheckRun: (run: WorkflowRun) => ReviewCheck | null;
  hasPublishedOutcome?: Published | undefined;
};
export type Candidate = Run &
  (
    | { kind: "verdict"; verdictCheck: ReviewCheck }
    | {
        kind: "blocked" | "invalid_suite" | "verdictless" | "walkback_limit";
        verdictCheck: ReviewCheck | null;
      }
  );
export type Resolution = Candidate & { sawCancelled: boolean };
type FileRule = { statuses?: string[]; filePatterns?: string[] };
export type ExemptBot = {
  login?: string;
  label?: string;
  userId?: number;
  branchExact?: string;
  branchPrefix?: string;
  requireVerifiedCommits?: boolean;
  allowedCommitterIds?: number[];
  branchFileRules?: Record<string, FileRule[]>;
  fileRules?: FileRule[];
};
export type MatchesCommitRule = (
  commit: Partial<PullCommit>,
  rule: ExemptBot,
  allowedCommitters: ReadonlySet<number | undefined>,
  requireVerified: boolean,
) => boolean;
export type BotEnvelope = {
  rule: ExemptBot;
  pr: ExemptPull;
  commits: Partial<PullCommit>[];
  headSha: string;
  repository: string;
};
export type BotReview = BotEnvelope & { files: Partial<ChangedFile>[] };
