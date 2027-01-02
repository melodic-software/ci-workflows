import type { ExemptBot } from "../_review-verdict/types.ts";
import type { User, WorkflowRun } from "../check-trusted-trigger/types.ts";
import type { DependabotPull, Reader } from "../resolve-pr-review-trigger/types.ts";

type FileRules = NonNullable<ExemptBot["fileRules"]>;

export interface Exemption {
  label: string;
  branchExact?: string;
  branchPrefix?: string;
  branchFileRules?: Record<string, FileRules>;
  fileRules?: FileRules;
  allowsManagedPaths?: boolean;
  allowsOwnCommits?: boolean;
  followsDependabotPolicy?: boolean;
}

type State = "success" | "failure" | "pending";

export interface Policy {
  context: string;
  writerAppId: number;
  states: Record<string, State>;
  exemptions: Record<string, Exemption>;
}

export type Pull = DependabotPull & {
  changed_files: number;
  labels: { name: string }[];
  auto_merge?: object | null;
};
export type PullReader = Reader & { standardsDir: string; pull: Pull };
export interface CommitStatus {
  target_url?: string | null;
  context: string;
  state: string;
  description: string | null;
  creator: User | null;
  created_at: string;
}
/** As GraphQL returns it: `state` is in capitals. */
export interface EarlierStatus {
  state: string;
  description: string | null;
  createdAt: string;
  creator: { databaseId?: number | null } | null;
}
interface EarlierCommit {
  oid: string;
  status: { context: EarlierStatus | null } | null;
}
interface EarlierReviews {
  repository: {
    pullRequest: {
      commits: { nodes: { commit: EarlierCommit }[]; pageInfo: { hasPreviousPage: boolean } };
      timelineItems: { nodes: { createdAt: string }[] };
    };
  };
}
export type GraphqlQuery = (query: string, variables: object) => Promise<EarlierReviews>;
export interface Verdict {
  state: State;
  description: string;
  approvalEnvironment?: string;
  /** Whether an approving review starts the merge. */
  startsMerge?: boolean;
  /** Whether a review requested changes and says which. */
  changesRequested?: boolean;
}
export interface PullRequestReview {
  id: number;
  state: string;
  body?: string | null;
  commit_id: string | null;
  submitted_at: string;
  user: User | null;
}
export interface VerdictFilter {
  trustedPeople: ReadonlySet<number>;
  headSha: string;
}
export type ReviewAnswer = Reader & VerdictFilter & { number: number };
export type ReviewEvent = ReviewAnswer & {
  /** The own statuses of the head commit, newest first. */
  statuses: CommitStatus[];
  isLabelHold: (status: CommitStatus) => boolean;
};
export type NewestReviewRequest = Reader & {
  statuses: CommitStatus[];
  result: CommitStatus;
  headSha: string;
  number: number;
};
export type OwnRun = Pick<WorkflowRun, "id" | "display_title" | "head_sha" | "status"> & {
  created_at: string;
  run_started_at: string;
};
export interface RunApproval {
  state: string;
  comment?: string | null;
  user: User | null;
  environments: { name: string }[];
}
interface ApprovalReader {
  get: (route: string) => Promise<RunApproval[]>;
  repository: string;
  trustedPeople: ReadonlySet<number>;
}
export type AnswerRequest = ApprovalReader & { runId: string | number; environment: string };
export type RejectionRequest = ApprovalReader & {
  workflowRun: { id: number; path: string } | undefined;
};
export interface ApprovalAnswer {
  runId: string;
  result: string;
}
export type Report = Verdict & { prNumber: number; sha: string };
export type ReportRequest = Reader & {
  graphql: GraphqlQuery;
  reviewOutcome: string;
  headSha: string;
  /** Why no review starts: workflows are paused, or AI reviews are switched off. */
  noReview: "" | "paused" | "off";
  approvalEnvironment: string;
  /** Whether the hold waits for an approving review. */
  approvingReview: boolean;
  /** Whether an approval may start the merge. */
  mergeAfterApproval: boolean;
  /** Whether a review was submitted or dismissed. */
  isReviewEvent: boolean;
  /** Whether a change that the review left waiting is security-sensitive. */
  needsApproval: boolean;
  approvalAnswer: ApprovalAnswer | null;
  trustedPeople: ReadonlySet<number>;
  mergeGroup: { ref: string; sha: string } | null;
  statusWriterId: number;
  standardsDir: string;
  hasPassedReview: (pull: Pull) => boolean;
};
