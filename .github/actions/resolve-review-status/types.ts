import type { ExemptBot } from "../_review-verdict/types.ts";
import type { User } from "../check-trusted-trigger/types.ts";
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
  created_at?: string;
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
export interface CommentActor {
  __typename: string;
  login: string;
  databaseId?: number | null;
}
export interface CommentChanges {
  repository: {
    pullRequest: {
      comments: {
        nodes: {
          author: CommentActor | null;
          editor: CommentActor | null;
          lastEditedAt: string | null;
        }[];
      };
      timelineItems: {
        nodes: {
          deletedCommentAuthor: CommentActor | null;
          actor: CommentActor | null;
          createdAt: string;
        }[];
      };
    };
  };
}
export type GraphqlQuery = <Answer = EarlierReviews>(
  query: string,
  variables: object,
) => Promise<Answer>;
export interface Verdict {
  state: State;
  description: string;
  approvalEnvironment?: string;
  /** Why a person must approve a change that the review itself does not hold. */
  demand?: string;
}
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
  /** Whether a change that the review left waiting is security-sensitive. */
  needsApproval: boolean;
  approvalAnswer: ApprovalAnswer | null;
  trustedPeople: ReadonlySet<number>;
  mergeGroup: { ref: string; sha: string } | null;
  statusWriterId: number;
  standardsDir: string;
  hasPassedReview: (pull: Pull) => boolean;
};
