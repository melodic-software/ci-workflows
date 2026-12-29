import type { ExecFileSyncOptionsWithBufferEncoding } from "node:child_process";

import type {
  PriorArtifactRecord,
  PriorCheckRunRecord,
  PriorWorkflowJobRecord,
  ReviewStatePayload,
  ReviewStateStageSnapshot,
} from "#automation-core/capabilities/pull-request-review";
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
import type { extractMergeQueuePrs, parseOptions } from "./verdict-schema.mjs";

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
export type QueueQuery = { o: string | undefined; r: string | undefined; b: string };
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
export type HeldEvidence = { commentDigest?: string; review?: string };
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
  status?: string;
  object?: { sha: string };
  commits?: number;
  changed_files?: number;
};
type Fields = { jobs: ReviewCheck[]; artifacts: Artifact[]; workflow_runs: WorkflowRun[] };
export type ReviewItem = Comment & Partial<PullCommit & ChangedFile>;
export type RestPage = Partial<Fields> & ExemptPull & { check_runs?: ReviewCheck[] };
export type RestResponse =
  RestPage | ((RestPage | ReviewItem[])[] & Partial<Record<keyof RestPage, never>>);
export type FlattenFieldPages = <Key extends keyof Fields>(
  pages: RestResponse,
  field: Key,
) => Fields[Key][number][];
export type Rest = (endpoint: string, options?: { paginate?: boolean }) => RestResponse;
export type ReadFile = (repo: string, artifactId: number, memberName: string) => string;
export type Log = (line: string) => void;
export interface Gh {
  rest: Rest;
  queryMergeQueue: (vars: QueueQuery) => GraphAnswer;
  queryPullRequestState: (query: PullQuery) => GraphAnswer;
  fetchArtifactFile: ReadFile;
  readArtifactFile: ReadFile;
  now: () => number;
  logNotice: Log;
  createEventSubscription: (params: { resourceUrl: string; events: readonly string[] }) => string;
  listenEvent: (params: {
    subscriptionId: string;
    timeoutSeconds: number;
  }) => { status: "event" | "timeout"; output: string } | { status: "error"; error?: string };
  deleteEventSubscription: (id: string) => void;
  sleep: (seconds: number) => void;
}
export type Options = ReturnType<typeof parseOptions> & {
  headRef?: string | undefined;
  reviewedSince?: string | undefined;
  defaultBranchRunsOnly?: boolean;
  passFileOnly?: boolean;
  isDependabot?: boolean;
};
export type Context = { gh: Gh; options: Options };
export type Review = Context & PullHead;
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
export type LatestCheck = (
  gh: Gh,
  options: Options,
  run: WorkflowRun,
  name: string,
) => ReviewCheck | null;
export type CreateCheckReader = (gh: Gh, options: Options, run: WorkflowRun) => CheckReader;
export type AssertPassingCheck = (
  check: ReviewCheck | null,
  run: WorkflowRun,
  label: string,
) => asserts check is ReviewCheck;
export type MarkFailure = <Args extends unknown[], Value>(
  read: (...args: Args) => Value,
) => (...args: Args) => Value;

type Run = { run: WorkflowRun };
type Checked = { verdictCheck: ReviewCheck };
type Artifacts = Pick<Fields, "artifacts">;
type Humans = { humans: readonly (number | undefined)[] };
type WithExemption = { exemption: Exemption };
export type RunUrl = { runUrl: string | number };
export type Exempt = Pick<Exemption, "exempt">;
export type PullReview = Review & {
  eventName: string;
  headRepo: string | undefined;
  prAuthor: string;
};
export type ExemptionRequest = Review & Pick<PullReview, "prAuthor">;
export type CommentRequest = Review & Exempt & Checked;
export type ListRunArtifacts = (gh: Gh, options: Options, runId: number) => Artifact[];
type CommentGuard = Review &
  Checked &
  RunUrl & {
    readVerdictComment: (params: CommentRequest) => CommentVerdict;
  };
export type PassingComment = CommentGuard & Exempt;
export type ExemptRun = CommentGuard & Run & { listRunArtifacts: ListRunArtifacts };
export type ReviewRequirements = Pick<Context, "options"> & Run & Exempt;
export type TelemetryRequest = Context & Pick<PullHead, "prNumber"> & Run & Artifacts & Exempt;
export type PassFileRequest = Review & Run & Partial<Artifacts> & { provenance: string };
type Dispatch = Review & Run & Artifacts;
export type DispatchRecord = Dispatch & { name: string; member: string };
export type DispatchEvidence = Dispatch & Checked & Exempt;
export type DispatchActor = Pick<Context, "options"> & Run & Humans & { readCheck: CheckReader };
export type DispatchCandidate = Review & Exempt & Run & Humans;
export type PossibleReview = Run & Artifacts & Exempt & Pick<PullHead, "prNumber">;
export type Newer = (run: WorkflowRun) => boolean;
export type SnapshotRequest = Review & Exempt;
export type DispatchReview = SnapshotRequest & { isNewer: Newer };
export type VerdictRun = Review & Run & Checked & WithExemption;
export type OutcomeQuery = Context & Run & { verdictCheck: ReviewCheck | null };
export type MatchedRun = Review & WithExemption & Snapshot & { latest: WorkflowRun };
export type PendingReview = Review & WithExemption & { eventName: string; snapshot: Snapshot };
export type PullInputs = PullHead & Pick<PullReview, "headRepo"> & Pick<Options, "repository">;
type EventReview = Context & { eventName: string };
export type QueuedPulls = {
  parsedRef: MergeRef;
  queueEntries: NonNullable<ReturnType<typeof extractMergeQueuePrs>>;
};
export type MergeGroupReview = EventReview &
  QueuedPulls & { exemptions?: ReadonlyMap<string, string> };
export type VerdictRequest = EventReview & { prNumber: number | string; headSha: string };

export type RunOrder = (run: WorkflowRun, other: WorkflowRun) => boolean;
export type Snapshot = { latest: WorkflowRun | null; nonSkipped: WorkflowRun[] };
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
export type Resolution = Candidate & { blockingPrId: number; sawCancelled: boolean };
export type Exemption = { exempt: boolean; label: string };
export type IsExemptWithoutVerdict = (
  exemption: Exemption,
  resolved: Resolution,
  latest: WorkflowRun,
) => boolean;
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
export type RawOptions = Record<string, unknown> & { "exempt-bots"?: ExemptBot[] };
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
export type Metadata = Record<string, string>;
export type ParsedComment = { error: "tampered" } | { error?: never; meta: Metadata } | null;
export type Timestamp = ReviewCheck["started_at"];
export interface Dimension {
  verdict: string | undefined;
  provenance: string | undefined;
  findings: string | undefined;
  released?: ReviewFile["released"];
  docsOnly?: boolean;
  exempt: boolean;
  allowCarriedForward: boolean;
}
export interface CommentQuery {
  comments: Comment[];
  headSha: string;
  startedAt: Timestamp;
  completedAt: Timestamp;
  botLogin: string;
  botId: number;
  exempt: boolean;
  allowCarriedForward?: boolean;
}
export type CommentVerdict =
  | { status: "valid"; provenance: string; meta: Metadata }
  | { status: "unreadable" | "missing" | "tampered" | "wrong_sha" | "not_pass" | "stale" };
