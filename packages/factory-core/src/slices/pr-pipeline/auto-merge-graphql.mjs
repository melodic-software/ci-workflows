/**
 * Pure GraphQL query and mutation builders for `stages.merge` auto-merge operations.
 * Zero Node builtins, zero I/O.
 */

/** @typedef {import("../../shared/policy-types.js").AutoMergeMutationSpec} AutoMergeMutationSpec */

export const SHA_PATTERN = /^[0-9a-f]{40}$/iu;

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

/**
 * Construct a SHA-bound pull-request GraphQL mutation spec.
 * @param {string} query
 * @param {{ readonly pullRequestId: string; readonly expectedHeadOid: string }} params
 * @returns {AutoMergeMutationSpec}
 */
function buildShaBoundPrMutation(query, { pullRequestId, expectedHeadOid }) {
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

/**
 * Construct a SHA-bound `enablePullRequestAutoMerge` (`mergeMethod: SQUASH`) GraphQL mutation spec.
 * @param {{ readonly pullRequestId: string; readonly expectedHeadOid: string }} params
 * @returns {AutoMergeMutationSpec}
 */
export function buildEnableAutoMergeMutation(params) {
  return buildShaBoundPrMutation(ENABLE_AUTO_MERGE_MUTATION, params);
}

/**
 * Construct a SHA-bound `enqueuePullRequest` GraphQL mutation spec.
 * @param {{ readonly pullRequestId: string; readonly expectedHeadOid: string }} params
 * @returns {AutoMergeMutationSpec}
 */
export function buildEnqueuePullRequestMutation(params) {
  return buildShaBoundPrMutation(ENQUEUE_PULL_REQUEST_MUTATION, params);
}

/**
 * Construct a SHA-bound `mergePullRequest` (`mergeMethod: SQUASH`) GraphQL mutation spec.
 * @param {{ readonly pullRequestId: string; readonly expectedHeadOid: string }} params
 * @returns {AutoMergeMutationSpec}
 */
export function buildMergePullRequestMutation(params) {
  return buildShaBoundPrMutation(MERGE_PULL_REQUEST_MUTATION, params);
}

/**
 * Construct a pull-request-ID-bound GraphQL mutation spec.
 * @param {string} query
 * @param {{ readonly pullRequestId: string }} params
 * @returns {AutoMergeMutationSpec}
 */
function buildPrIdMutation(query, { pullRequestId }) {
  const id = typeof pullRequestId === "string" ? pullRequestId.trim() : "";
  if (id === "") {
    throw new Error("pullRequestId must be a non-empty string");
  }
  return Object.freeze({
    query,
    variables: Object.freeze({ pullRequestId: id }),
  });
}

/**
 * Construct a `disablePullRequestAutoMerge` GraphQL mutation spec.
 * @param {{ readonly pullRequestId: string }} params
 * @returns {AutoMergeMutationSpec}
 */
export function buildDisableAutoMergeMutation(params) {
  return buildPrIdMutation(DISABLE_AUTO_MERGE_MUTATION, params);
}

/**
 * Construct a `dequeuePullRequest` GraphQL mutation spec.
 * @param {{ readonly pullRequestId: string }} params
 * @returns {AutoMergeMutationSpec}
 */
export function buildDequeuePullRequestMutation(params) {
  return buildPrIdMutation(DEQUEUE_PULL_REQUEST_MUTATION, params);
}
