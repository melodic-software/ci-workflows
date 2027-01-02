"use strict";

const { paginateGraphqlConnection } = require("#automation-core/runtime");

const MAX_REVIEW_THREAD_PAGES = 20;
const REVIEW_THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved path line
          comments(first: 1) { nodes { author { __typename login ... on User { databaseId } } authorAssociation body pullRequestReview { fullDatabaseId submittedAt } } }
        }
      }
    }
  }
}`;

async function readReviewThreads({ github, repo, core, prNumber }) {
  const { items, truncated, stopReason } = await paginateGraphqlConnection(
    async (cursor) => {
      const { repository } = await github.graphql(REVIEW_THREADS_QUERY, {
        owner: repo.owner,
        repo: repo.repo,
        number: prNumber,
        cursor,
      });
      return repository.pullRequest.reviewThreads;
    },
    { maxPages: MAX_REVIEW_THREAD_PAGES },
  );
  if (truncated) core.info(`Read only the first ${items.length} review threads (${stopReason}).`);
  return { reviewThreads: items, reviewThreadsTruncated: truncated };
}

module.exports = { readReviewThreads };
