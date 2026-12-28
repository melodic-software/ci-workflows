import type { GitHubApiClient } from "#automation-core/code-hosting";

import type {
  GitHubClient,
  LabelNode,
  Log,
  MergeStateStatus,
  PullReader,
} from "../automerge-dependabot/types.ts";

interface Connection<T> {
  nodes?: T[];
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | undefined;
}

export interface PullState {
  author?: { databaseId?: number } | null;
  baseRefName?: string;
  isCrossRepository?: boolean;
  isInMergeQueue?: boolean;
  mergeQueue?: { id?: string } | null;
  mergeStateStatus?: MergeStateStatus;
  labels?: Connection<LabelNode>;
  reviewThreads?: Connection<{ isResolved?: boolean }>;
}

export type Payload = { pullRequest?: PullState | null };
export type StateResponse = { repository?: Payload | null };
export type MutationVariables = { pullRequestId: string; expectedHeadOid?: string };
export interface MutationResponse {
  enablePullRequestAutoMerge?: {
    pullRequest?: { autoMergeRequest?: { enabledAt?: string } | null };
  };
  enqueuePullRequest?: { mergeQueueEntry?: { id?: string } };
}

interface Summary {
  addHeading(text: string, level: number): Summary;
  addTable(rows: (string | { data: string; header: boolean })[][]): Summary;
  write(): Promise<unknown>;
}
export interface Core extends Pick<Log, "info" | "warning"> {
  setOutput(name: "auto-merge-status" | "auto-merge-reason" | "merge-route", value: string): void;
  summary: Summary;
}
export interface Step {
  github: Pick<GitHubClient, "graphql">;
  core: Core;
  env?: NodeJS.ProcessEnv;
}
export type WithContext = Pick<PullReader, "context">;
export type Dequeue = Step & WithContext & { github: GitHubApiClient };
