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

export type Pull = DependabotPull & { changed_files: number; labels: { name: string }[] };
export type PullReader = Reader & { standardsDir: string; pull: Pull };
export interface CommitStatus {
  target_url?: string | null;
  context: string;
  state: string;
  description: string | null;
  creator: User | null;
}
export interface Verdict {
  state: State;
  description: string;
  approvalEnvironment?: string;
}
/** An entry of the review history of a workflow run. */
export interface RunApproval {
  state: string;
  user: User | null;
  environments: { name: string }[];
}
/** How the job that waited in the environment ended. */
export interface ApprovalAnswer {
  runId: string;
  result: string;
}
export type Report = Verdict & { prNumber: number; sha: string };
export type ReportRequest = Reader & {
  reviewOutcome: string;
  headSha: string;
  approvalEnvironment: string;
  approvalAnswer: ApprovalAnswer | null;
  trustedPeople: ReadonlySet<number>;
  mergeGroup: { ref: string; sha: string } | null;
  statusWriterId: number;
  standardsDir: string;
  hasPassedReview: (pull: Pull) => boolean;
};
