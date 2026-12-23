import {
  ENABLE_PR_AUTO_MERGE_MUTATION,
  RESOLVE_REVIEW_THREAD_MUTATION,
} from "#shared/code-hosting/index.ts";

import type { PullRequestMergeMethod } from "./auto-merge-eligibility.ts";

export interface GraphqlMutationSpec<TVariables> {
  readonly query: string;
  readonly variables: TVariables;
}

/** Build a typed GraphQL mutation payload to enable native GitHub PR auto-merge. */
export function buildEnableAutoMergeMutationSpec(
  pullRequestId: string,
  mergeMethod: PullRequestMergeMethod = "SQUASH",
): GraphqlMutationSpec<{
  readonly pullRequestId: string;
  readonly mergeMethod: PullRequestMergeMethod;
}> {
  return {
    query: ENABLE_PR_AUTO_MERGE_MUTATION,
    variables: { pullRequestId, mergeMethod },
  };
}

/** Build a typed GraphQL mutation payload to resolve one outdated bot review thread. */
export function buildResolveThreadMutationSpec(
  threadId: string,
): GraphqlMutationSpec<{ readonly threadId: string }> {
  return {
    query: RESOLVE_REVIEW_THREAD_MUTATION,
    variables: { threadId },
  };
}
