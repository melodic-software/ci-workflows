export const PR_METADATA_GRAPHQL_QUERY = `
query AutomationPullRequestMetadata($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      number
      url
      state
      isDraft
      mergeable
      isInMergeQueue
      autoMergeRequest {
        mergeMethod
      }
      reviewDecision
      baseRefName
      headRefOid
    }
  }
}
`;

export const PR_FILES_GRAPHQL_QUERY = `
query AutomationPullRequestFiles($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: 100, after: $after) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          path
          changeType
          additions
          deletions
        }
      }
    }
  }
}
`;

export const PR_COMMITS_GRAPHQL_QUERY = `
query AutomationPullRequestCommits($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(first: 100, after: $after) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          commit {
            oid
            messageHeadline
            message
            author {
              user {
                login
              }
            }
          }
        }
      }
    }
  }
}
`;

export const PR_REVIEW_THREADS_GRAPHQL_QUERY = `
query AutomationPullRequestReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          path
        }
      }
    }
  }
}
`;

export const ENABLE_PR_AUTO_MERGE_MUTATION = `
mutation AutomationEnableAutoMerge($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!, $expectedHeadOid: GitObjectID) {
  enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod, expectedHeadOid: $expectedHeadOid }) {
    pullRequest {
      id
      number
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}
`;

export const RESOLVE_REVIEW_THREAD_MUTATION = `
mutation AutomationResolveReviewThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
    }
  }
}
`;
