/**
 * Pure GraphQL query and mutation builders for `stages.merge` auto-merge operations.
 * Zero Node builtins, zero I/O.
 */

import { SHA_PATTERN } from "../../shared/constants.mjs";
import type { AutoMergeMutationSpec } from "../../shared/policy-types.ts";

export { SHA_PATTERN };

export const AUTO_MERGE_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        id
        state
        isDraft
        isCrossRepository
        headRefOid
        mergeStateStatus
        isInMergeQueue
        mergeQueue {
          id
        }
        headRepository {
          nameWithOwner
        }
        baseRepository {
          nameWithOwner
        }
        autoMergeRequest {
          enabledAt
        }
        labels(first: 100) {
          pageInfo {
            hasNextPage
          }
          nodes {
            name
          }
        }
        reviewThreads(first: 100) {
          totalCount
          pageInfo {
            hasNextPage
          }
          nodes {
            isResolved
          }
        }
      }
    }
  }
`.trim();

export const ENABLE_AUTO_MERGE_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: SQUASH, expectedHeadOid: $expectedHeadOid }) {
      pullRequest {
        id
        autoMergeRequest {
          enabledAt
        }
      }
    }
  }
`.trim();

export const ENQUEUE_PULL_REQUEST_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }) {
      mergeQueueEntry {
        id
      }
    }
  }
`.trim();

export const MERGE_PULL_REQUEST_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    mergePullRequest(input: { pullRequestId: $pullRequestId, mergeMethod: SQUASH, expectedHeadOid: $expectedHeadOid }) {
      pullRequest {
        id
        merged
      }
    }
  }
`.trim();

export const DISABLE_AUTO_MERGE_MUTATION = `
  mutation($pullRequestId: ID!) {
    disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
      pullRequest {
        id
        autoMergeRequest {
          enabledAt
        }
      }
    }
  }
`.trim();

export const DEQUEUE_PULL_REQUEST_MUTATION = `
  mutation($pullRequestId: ID!) {
    dequeuePullRequest(input: { id: $pullRequestId }) {
      mergeQueueEntry {
        id
      }
    }
  }
`.trim();

export interface ShaBoundPrMutationParams {
  readonly pullRequestId: string;
  readonly expectedHeadOid: string;
}

function buildShaBoundPrMutation(
  query: string,
  { pullRequestId, expectedHeadOid }: ShaBoundPrMutationParams,
): AutoMergeMutationSpec {
  const id = typeof pullRequestId === "string" ? pullRequestId.trim() : "";
  if (id === "") {
    throw new Error("pullRequestId must be a non-empty string");
  }
  const headOid =
    typeof expectedHeadOid === "string" ? expectedHeadOid.trim() : "";
  if (!SHA_PATTERN.test(headOid)) {
    throw new Error("expectedHeadOid must be a 40-hex commit SHA");
  }
  return Object.freeze({
    query,
    variables: Object.freeze({ pullRequestId: id, expectedHeadOid: headOid }),
  });
}

export function buildEnableAutoMergeMutation(
  params: ShaBoundPrMutationParams,
): AutoMergeMutationSpec {
  return buildShaBoundPrMutation(ENABLE_AUTO_MERGE_MUTATION, params);
}

export function buildEnqueuePullRequestMutation(
  params: ShaBoundPrMutationParams,
): AutoMergeMutationSpec {
  return buildShaBoundPrMutation(ENQUEUE_PULL_REQUEST_MUTATION, params);
}

export function buildMergePullRequestMutation(
  params: ShaBoundPrMutationParams,
): AutoMergeMutationSpec {
  return buildShaBoundPrMutation(MERGE_PULL_REQUEST_MUTATION, params);
}

function buildPrIdMutation(
  query: string,
  { pullRequestId }: { readonly pullRequestId: string },
): AutoMergeMutationSpec {
  const id = typeof pullRequestId === "string" ? pullRequestId.trim() : "";
  if (id === "") {
    throw new Error("pullRequestId must be a non-empty string");
  }
  return Object.freeze({
    query,
    variables: Object.freeze({ pullRequestId: id }),
  });
}

export function buildDisableAutoMergeMutation(params: {
  readonly pullRequestId: string;
}): AutoMergeMutationSpec {
  return buildPrIdMutation(DISABLE_AUTO_MERGE_MUTATION, params);
}

export function buildDequeuePullRequestMutation(params: {
  readonly pullRequestId: string;
}): AutoMergeMutationSpec {
  return buildPrIdMutation(DEQUEUE_PULL_REQUEST_MUTATION, params);
}
