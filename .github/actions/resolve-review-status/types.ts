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

export interface Policy {
  context: string;
  states: Record<string, "success" | "failure">;
  exemptions: Record<string, Exemption>;
}

export type Pull = DependabotPull & { changed_files: number };
export type PullReader = Reader & { standardsDir: string; pull: Pull };
export interface CommitStatus {
  context: string;
  state: string;
  description: string | null;
  creator: User | null;
}
export interface Report {
  prNumber: number;
  sha: string;
  state: "success" | "failure";
  description: string;
}
export type ReportRequest = Reader & {
  reviewOutcome: string;
  headSha: string;
  mergeGroup: { ref: string; sha: string } | null;
  statusWriterId: number | undefined;
  standardsDir: string;
};
