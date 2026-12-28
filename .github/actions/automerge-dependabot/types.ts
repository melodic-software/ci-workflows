import type {
  CHECK_CONCLUSIONS,
  GATE_STATES,
  MERGE_OUTCOMES,
  MERGE_STRATEGIES,
} from "./constants.cjs";

export interface RepositoryRef {
  readonly owner: string;
  readonly repo: string;
}

interface Account {
  readonly id?: number;
  readonly login?: string;
  readonly type?: string;
}

export interface PullRequest {
  readonly number: number;
  readonly state: typeof GATE_STATES.OPEN | "closed";
  readonly title: string;
  readonly body: string | null;
  readonly node_id: string;
  readonly created_at: string;
  readonly user: Account | null;
  readonly head: {
    readonly ref: string;
    readonly sha: string;
    readonly repo: { readonly full_name: string } | null;
  };
  readonly base: { readonly ref: string; readonly sha: string };
  readonly auto_merge: { readonly enabled_by: Account | null } | null;
}

export interface PullComment {
  readonly user: Account | null;
  readonly body?: string;
}

export interface PullCommit {
  readonly sha: string;
  readonly author: Account | null;
  readonly committer: Account | null;
  readonly commit: {
    readonly message: string;
    readonly verification: { readonly verified: boolean; readonly reason: string };
  };
}

type PendingStatus = "queued" | "in_progress" | "waiting" | "requested" | "pending";
export interface CheckRun {
  readonly id: number;
  readonly status: PendingStatus | typeof GATE_STATES.COMPLETED;
  readonly conclusion: (typeof CHECK_CONCLUSIONS)[keyof typeof CHECK_CONCLUSIONS] | null;
}

export interface ChangedFile {
  readonly filename: string;
  readonly previous_filename?: string;
  readonly status: string;
}

interface BranchRule {
  readonly type: string;
  readonly parameters?: {
    readonly required_status_checks?: readonly { readonly context: string }[];
  };
}

export interface ReviewRun {
  readonly id: number;
  readonly run_attempt?: number;
  readonly path: string;
  readonly event: string;
  readonly display_title: string;
  readonly head_branch: string | null;
  readonly head_repository: { readonly full_name: string } | null;
  readonly actor: Account | null;
  readonly conclusion: string | null;
  readonly referenced_workflows?: readonly { readonly path: string }[] | null;
}

interface RunArtifact {
  readonly id: number;
  readonly name: string;
  readonly expired: boolean;
}

type Endpoint<Params, Data> = (params: Params) => Promise<{ data: Data }>;
type PageSize = { per_page: number };
type ListEndpoint<Params, Item> = Endpoint<RepositoryRef & PageSize & Params, Item[]>;
type PullNumber = { pull_number: number };
type WritePull<Params> = Endpoint<RepositoryRef & PullNumber & Params, unknown>;
type CheckFilter = { ref: string; check_name: string; filter: "latest" };
type FileContent = { path: string; ref: string; mediaType: { format: "raw" } };
type RunFilter = {
  workflow_id: string;
  event: string;
  actor: string;
  status: string;
  created: string;
};
type ArtifactDownload = { artifact_id: number; archive_format: "zip" };

interface Endpoints {
  readonly repos: {
    readonly get: Endpoint<
      RepositoryRef,
      { visibility?: string; full_name: string; default_branch: string }
    >;
    readonly getContent: Endpoint<RepositoryRef & FileContent, unknown>;
    readonly compareCommitsWithBasehead: Endpoint<
      RepositoryRef & Partial<PageSize> & { basehead: string },
      { behind_by: number; files?: ChangedFile[]; merge_base_commit: { sha: string } }
    >;
  };
  readonly pulls: {
    readonly get: Endpoint<RepositoryRef & PullNumber, PullRequest>;
    readonly list: ListEndpoint<{ state: typeof GATE_STATES.OPEN }, PullRequest>;
    readonly listCommits: ListEndpoint<PullNumber, PullCommit>;
    readonly listFiles: ListEndpoint<PullNumber, ChangedFile>;
    readonly merge: WritePull<{ merge_method: "squash"; sha: string }>;
    readonly updateBranch: WritePull<{ expected_head_sha: string }>;
  };
  readonly checks: {
    readonly listForRef: ListEndpoint<CheckFilter, CheckRun>;
  };
  readonly issues: {
    readonly createComment: Endpoint<
      RepositoryRef & { issue_number: number; body: string },
      unknown
    >;
    readonly listComments: ListEndpoint<{ issue_number: number }, PullComment>;
  };
  readonly actions: {
    readonly listWorkflowRuns: ListEndpoint<RunFilter, ReviewRun>;
    readonly listWorkflowRunArtifacts: ListEndpoint<{ run_id: number; name: string }, RunArtifact>;
    readonly downloadArtifact: Endpoint<RepositoryRef & ArtifactDownload, ArrayBuffer>;
  };
}

type LogLine = (message: string) => void;

export interface Log {
  readonly info: LogLine;
  readonly notice: LogLine;
  readonly warning: LogLine;
}

export interface ActionCore extends Log {
  readonly setFailed: LogLine;
  readonly setOutput: (name: FleetOutput | "has-open-dependabot-prs", value: string) => void;
  readonly summary: JobSummary;
}

interface JobSummary {
  readonly addRaw: (text: string) => JobSummary;
  readonly write: () => Promise<unknown>;
}

export interface GitHubClient {
  log: unknown;
  readonly rest: Endpoints;
  readonly paginate: <Params, Item>(
    endpoint: Endpoint<Params, Item[]>,
    params: Params,
  ) => Promise<Item[]>;
  readonly request: (
    route: "GET /repos/{owner}/{repo}/rules/branches/{branch}",
    params: RepositoryRef & PageSize & { branch: string },
  ) => Promise<{ data: BranchRule[] }>;
  readonly graphql: <Response>(query: string, variables: object) => Promise<Response>;
}

export type MergeStrategy = (typeof MERGE_STRATEGIES)[keyof typeof MERGE_STRATEGIES];
export type MergeOutcome = (typeof MERGE_OUTCOMES)[keyof typeof MERGE_OUTCOMES];
export type MergeVariables = { id: string; head: string };
export type PullReader = { github: GitHubClient; context: { repo: RepositoryRef } };
export type PullQuery = PullReader & { pullNumber: number };
type FleetOperation = "list" | "evaluate" | "merge";
type FleetOutput = "matrix" | "has-work" | "writes-contents" | "has-workflow-changes";
export type PathGroup = "owner" | "session";

/** https://docs.github.com/en/graphql/reference/enums#mergestatestatus */
export type MergeStateStatus =
  "BEHIND" | "BLOCKED" | "CLEAN" | "DIRTY" | "DRAFT" | "HAS_HOOKS" | "UNKNOWN" | "UNSTABLE";

interface Nodes<Node> {
  readonly nodes: readonly Node[];
}

interface Page<Node> extends Nodes<Node> {
  readonly pageInfo: { readonly hasNextPage: boolean };
}

export interface LabelNode {
  readonly name?: string;
  readonly label?: { readonly name: string } | null;
}

interface TypedEvent {
  readonly __typename: string;
}

interface QueueEvent {
  readonly __typename:
    | "PullRequestCommit"
    | "HeadRefForcePushedEvent"
    | "RemovedFromMergeQueueEvent";
  readonly reason?: string | null;
}

interface PullState {
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly isInMergeQueue: boolean;
  readonly mergeStateStatus: MergeStateStatus;
  readonly headRefOid: string;
  readonly baseRefName: string;
  readonly changedFiles: number;
  readonly labels: Nodes<LabelNode> & { readonly totalCount: number };
  readonly baseChanges: Nodes<TypedEvent>;
  readonly labelEvents: Page<LabelNode>;
  readonly queueEvents: Nodes<QueueEvent>;
}

interface SameBranchPull {
  readonly number: number;
  readonly baseRefName: string;
  readonly isCrossRepository: boolean;
  readonly baseChanges: Nodes<TypedEvent>;
}

export interface PullFactsResponse {
  readonly repository: {
    readonly pullRequest: PullState;
    readonly pullRequests: Page<SameBranchPull>;
  };
}

export interface PullFacts extends PullState {
  readonly sameBranch: Page<SameBranchPull>;
}

export interface Failure {
  readonly failure: string;
}

export type PathList = Readonly<Record<PathGroup, readonly string[]>>;
export type PathRules = Readonly<Record<PathGroup, readonly RegExp[]>>;

export interface ListedPath {
  readonly path: string;
  readonly group: PathGroup;
}

export interface AutomationSettings {
  readonly checks?: {
    readonly staticAnalysis?: {
      readonly mode?: unknown;
      readonly tools?: Readonly<Record<string, unknown>>;
    };
    readonly runChecks?: Readonly<Record<string, unknown>>;
  };
}

export type Sleep = (milliseconds: number) => Promise<unknown>;

export type FleetEnvironment = {
  readonly APP_SLUG: string;
  readonly DRY_RUN: string;
  readonly OPERATION: FleetOperation;
  readonly OPTIONS_JSON?: string;
  readonly OWNER: string;
  readonly PLAN_FILE: string;
  readonly READ_TOKEN?: string;
  readonly REPOSITORIES: string;
  readonly REPOSITORY: string;
  readonly REVIEW_TOKEN?: string;
  readonly SESSION_PULL_REQUESTS: string;
  readonly WRITE_TOKEN?: string;
};

export interface RepositoryTarget {
  readonly github: GitHubClient;
  readonly repo: RepositoryRef;
  readonly fullName: string;
  readonly branch: string;
  readonly isPublic: boolean;
  readonly log: Log;
  readonly appSlug: string;
}

export interface ReviewOnlyEntry {
  readonly repository: string;
  readonly dependency: string;
  readonly ecosystem?: string;
  readonly directory?: string | undefined;
}

interface TrustTier {
  readonly autoMergeUpdates: readonly string[];
  readonly majorGate: string;
  readonly nonMajorGate?: string;
  readonly ecosystems?: Readonly<Record<string, string[]>>;
}

export type TrustTiers = Readonly<Record<string, TrustTier>> & {
  readonly own: Required<Pick<TrustTier, "ecosystems">> & TrustTier;
  readonly community: TrustTier;
};

export type GateEnvironment = {
  readonly PUBLISHER_ALLOWLIST?: string;
  readonly PACKAGE_AUTO_MERGE?: string;
  readonly REVIEW_ONLY_DEPENDENCIES?: string;
  readonly PR_NUMBER?: string;
  readonly SENDER_ID?: string;
  readonly METADATA_OUTCOME?: string;
  readonly UPDATED_DEPENDENCIES_JSON?: string;
  readonly REVIEW_ONLY_LOCKFILE?: string;
  readonly APP_SLUG?: string;
  readonly GITHUB_WORKSPACE?: string;
  readonly APP_TOKEN?: string;
};

export interface GateInputs {
  readonly publisherAllowlist: string | undefined;
  readonly packageAutoMerge: string | undefined;
  readonly reviewOnly: string | undefined;
  readonly verdictAuthors?: unknown;
  readonly policyVersion?: 2 | 3;
  readonly repository?: string;
  readonly trustTiers?: TrustTiers;
  readonly ecosystems?: readonly string[];
  readonly ownGlobs?: readonly string[];
  readonly policyReviewOnly?: readonly ReviewOnlyEntry[];
  readonly publisherAllowlistOverride?: boolean;
  readonly changedFilePaths?: readonly string[];
}

export type ResolvedPolicy = { readonly inputs: GateInputs } | Failure;
export type MergePolicy = { readonly strategy: MergeStrategy } & (
  | (Failure & { readonly actorsFile?: string })
  | { readonly inputs: GateInputs; readonly actorsFile: string }
);

export type ProveReview = () => Promise<string>;
type ReviewProver = (pr: PullRequest, actorsFile: string | undefined) => ProveReview;
export type CreateProver = (
  options: RepositoryTarget & { env: FleetEnvironment },
) => Promise<ReviewProver | undefined>;

interface MergeRules {
  readonly policy: MergePolicy;
  readonly rules: PathRules | Failure;
  readonly prove: ReviewProver;
}

export type JudgeContext = Omit<RepositoryTarget, "log"> & MergeRules & { readonly sleep: Sleep };

export type Verdict =
  | { readonly merge: true; readonly workflows: boolean; readonly refused?: never }
  | {
      readonly merge?: never;
      readonly reason: string;
      readonly refused?: boolean;
      readonly listed?: ListedPath;
    };

export interface PlannedPull {
  readonly number: number;
  readonly headSha: string;
}

export interface MergePlan {
  merges: PlannedPull[];
  comments: (ListedPath & { readonly number: number })[];
  disarms: PlannedPull[];
  workflows: boolean;
  unreadable: boolean;
  counts: Record<MergeOutcome, number>;
}

export type StandardsPolicy = { readonly text: string; readonly actorsFile: string } | Failure;

export interface JobClients {
  readonly github: GitHubClient;
  readonly core: ActionCore;
  readonly env: FleetEnvironment;
  readonly writer?: GitHubClient | undefined;
}

export interface StepOptions extends JobClients {
  readonly readStandards: (env: FleetEnvironment) => StandardsPolicy;
  readonly createProver: CreateProver;
  readonly sleep: Sleep;
}
