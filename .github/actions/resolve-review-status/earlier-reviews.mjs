// @ts-check
/** @import { EarlierStatus, GraphqlQuery } from "./types.ts" */

const EARLIER_REVIEWS = `
  query EarlierReviews($owner: String!, $name: String!, $number: Int!, $context: String!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        commits(last: 100) {
          pageInfo { hasPreviousPage }
          nodes {
            commit {
              oid
              status {
                context(name: $context) {
                  state
                  description
                  createdAt
                  creator { ... on Bot { databaseId } }
                }
              }
            }
          }
        }
        timelineItems(last: 1, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
          nodes { ... on HeadRefForcePushedEvent { createdAt } }
        }
      }
    }
  }
`;

/** @param {{ url: string, token: string | undefined }} config @returns {GraphqlQuery} */
export function createGraphql({ url, token }) {
  return async (query, variables) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw new Error(`GraphQL HTTP ${response.status}`);
    const { data, errors } = await response.json();
    if (errors?.length) throw new Error(`GraphQL: ${errors[0].message}`);
    return data;
  };
}

/**
 * The statuses of the other commits of a pull request, newest first. Commits
 * that a force-push replaced are missing, so the time of the last one counts.
 *
 * @param {{ graphql: GraphqlQuery, repository: string, number: number, headSha: string, context: string, statusWriterId: number }} params
 * @returns {Promise<{ statuses: EarlierStatus[], isPartial: boolean, rewrittenAt: string }>} `isPartial` when the pull request has more commits than were read
 */
export async function readEarlierStatuses(params) {
  const { graphql, repository, number, headSha, context, statusWriterId } = params;
  const [owner, name] = repository.split("/");
  const data = await graphql(EARLIER_REVIEWS, { owner, name, number, context });
  const { commits, timelineItems } = data.repository.pullRequest;
  const statuses = commits.nodes
    .filter(({ commit }) => commit.oid !== headSha)
    .flatMap(({ commit }) => commit.status?.context ?? [])
    .filter(({ creator }) => creator?.databaseId === statusWriterId)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    statuses,
    isPartial: commits.pageInfo.hasPreviousPage,
    rewrittenAt: timelineItems.nodes[0]?.createdAt ?? "",
  };
}
