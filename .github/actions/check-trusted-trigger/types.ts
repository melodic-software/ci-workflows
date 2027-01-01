import type {
  PriorCheckRunRecord,
  PriorWorkflowRunRecord,
} from "#automation-core/capabilities/pull-request-review";

export interface User {
  readonly id?: number;
  readonly login?: string;
  readonly type?: string;
}

export interface ReviewRun {
  readonly id: number;
  readonly run_attempt?: number;
  readonly path: string;
  readonly event: string;
  readonly display_title: string;
  readonly head_branch: string | null;
  readonly head_repository: { readonly full_name: string } | null;
  readonly actor: User | null;
  readonly conclusion: string | null;
  readonly referenced_workflows?: readonly { readonly path: string }[] | null;
}

export type Sleep = (milliseconds: number) => Promise<unknown>;
export type Account = User | null | undefined;
export type ActorIds = ReadonlySet<number | undefined>;
export type AccountIdentity = { id: number | undefined; association?: string | undefined };
export interface TrustedList {
  ids: Set<number>;
  humans: Set<number>;
  logins: Map<string, number>;
}

type Repository = { id?: number; full_name: string; default_branch?: string; private?: boolean };
type Branch = { ref: string; sha: string };
export interface TriggerPull {
  number: number;
  state: "open" | "closed";
  user: User | null;
  head: Branch & { repo: Repository | null };
  base: Branch & { repo?: Partial<Repository> };
  draft?: boolean;
  labels?: { name?: string }[];
  author_association?: string;
  stack?: { base?: Branch };
}

export type WorkflowRun = ReviewRun &
  Pick<
    PriorWorkflowRunRecord,
    "run_attempt" | "repository" | "status" | "head_sha" | "pull_requests"
  > & {
    head_repository: Repository | null;
    triggering_actor?: Account;
    check_suite_id?: number;
    html_url?: string;
    run_started_at?: string;
  };

export interface TriggerEvent {
  action?: string;
  changes?: { base?: unknown };
  sender?: Account;
  issue?: { number?: number; user?: Account };
  label?: { name: string };
  issue_field?: { id?: unknown };
  issue_field_value?: { option?: { id?: unknown } };
  repository?: Partial<Repository>;
  workflow_run?: WorkflowRun;
  pull_request?: TriggerPull;
  ref?: string;
}

export type Job = Pick<PriorCheckRunRecord, "name" | "status" | "conclusion">;
export type Jobs = { jobs: Job[]; total_count?: number };
export type Runs = { workflow_runs: WorkflowRun[]; total_count: number };
interface FieldOption {
  name?: string;
  fullDatabaseId?: string | number;
}
type IssueField = FieldOption & { __typename?: string; options?: FieldOption[] };
export type PullDetails = Partial<Pick<TriggerPull, "head" | "base" | "number" | "user" | "stack">>;
type GitHubResponse = PullDetails &
  Partial<WorkflowRun & Jobs> &
  AutomationConfig & {
    ref?: string;
    object?: { sha?: string };
    data?: { repository?: { issueFields?: { nodes?: IssueField[] } } };
  };
type RawContent = string & Partial<Record<keyof GitHubResponse, never>>;
export type GitHub = (
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<GitHubResponse | RawContent>;

export interface FieldName {
  name: string;
  option: string;
}
export interface FieldId {
  id: string;
  option: string;
}
export interface IssueFilter {
  appLabel: string;
  appField: FieldId | null;
  appFieldName: FieldName | null;
  appFieldConfig: string;
}
interface RunRequest {
  github: GitHub;
  repository: string;
  runId: string;
}
export interface Rerun extends RunRequest {
  runAttempt: string;
  deniedIds: ActorIds;
}
export interface ActorCheck extends Rerun {
  list: TrustedList;
  requireKind: string;
  lanesAppId: number | null;
}
export type Attempt = RunRequest & { attempt: number };
export type Conclusions = ReadonlySet<Job["conclusion"]>;
export type UpstreamJob = Attempt & { jobName: string; allowedConclusions: Conclusions };
export type ParseTokens = (
  raw: string,
  isValid: (token: string) => boolean,
  options?: { allowEmpty?: boolean },
) => Set<string>;
export interface WorkflowFilter {
  trustedWorkflowRunPath: string;
  trustedWorkflowRunJob?: string;
  trustedWorkflowRunConclusions?: string;
  trustedWorkflowRunEvents?: string;
}
export interface ScheduleFilter {
  ref?: string;
  sha?: string;
}
export type Trigger = Pick<RunRequest, "github" | "repository"> & { event: TriggerEvent };
export type ActorOptions = Omit<ActorCheck, "lanesAppId"> &
  Trigger &
  Partial<IssueFilter & WorkflowFilter> &
  ScheduleFilter & {
    eventName: string | undefined;
    lanesAppId?: number | null;
    botSenderIds?: ActorIds;
    allowSchedule?: boolean;
    allowMergeQueuePush?: boolean;
    issueAuthor?: boolean;
  };
export type AppCheck = Trigger & Rerun & IssueFilter & { list: TrustedList; lanesAppId: number };
export type SenderCheck = Trigger & Rerun & { pool: ActorIds; botSenderIds: ActorIds };
export type IssueSenderCheck = SenderCheck & ActorCheck & IssueFilter & { issueAuthor: boolean };
export type PushCheck = Trigger & Rerun & { pool: ActorIds; allowMergeQueuePush: boolean };
export type TriggerOptions = Partial<Omit<ActorOptions, "repository">> &
  Pick<ActorOptions, "event" | "github" | "list"> & {
    eventName?: string | undefined;
    repository?: string | undefined;
    prNumber?: string | undefined;
    requirePr?: string;
    sleep?: Sleep;
    attemptTimeoutMs?: number | undefined;
  };

export type PullRequestTrigger = Trigger &
  Pick<TriggerOptions, "eventName" | "prNumber" | "attemptTimeoutMs"> & { sleep: Sleep };
export type PullActors = Rerun & { ids: ActorIds; actors: Account[]; author: Account };

export type AutomationConfig = {
  triggers?: unknown;
  verifyTrigger?: unknown;
  capabilities?: { "verify-trigger"?: { options?: unknown } };
};

export type Options = Record<string, unknown>;
export type ReadPublicOption = (
  explicitValue: string | undefined,
  key: string,
  overlay: Options,
  fallback: Options | undefined,
) => string;
export interface Dependencies {
  env?: NodeJS.ProcessEnv;
  github?: GitHub;
  sleep?: Sleep;
  attemptTimeoutMs?: number;
}

export type PullLookup = (
  github: GitHub,
  repository: string,
  number: string | undefined,
  sleep: Sleep,
) => Promise<PullDetails>;
export type ReadPull = (
  github: GitHub,
  base: string,
  prNumber: string | undefined,
  sleep: Sleep,
  confirmable?: (pull: PullDetails) => boolean,
) => Promise<{ pull: PullDetails; headConfirmed: boolean }>;
export type ResolveRunPull = (
  github: GitHub,
  repository: string,
  run: WorkflowRun,
  attemptTimeoutMs: number | undefined,
) => Promise<TriggerPull>;
export type ReadOrRefuse = (
  github: GitHub,
  apiPath: string,
  reason?: string,
) => Promise<GitHubResponse>;
export type ReadRerunner = (
  github: GitHub,
  repository: string,
  runId: string,
  runAttempt: string,
) => Promise<number>;
export type RequireOnDefaultBranch = (
  github: GitHub,
  repository: string,
  defaultBranch: string | undefined,
  headSha: string | undefined,
  reason: string,
) => Promise<void>;

export type FieldConfig = { "field-id"?: unknown; options?: unknown };
type Fields = Record<string, FieldConfig>;
export type FieldDocument = { issueFields?: Fields; fields?: Fields; issueStatus?: FieldConfig };
