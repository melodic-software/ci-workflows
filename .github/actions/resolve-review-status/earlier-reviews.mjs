// @ts-check
/** @import { EarlierStatus, GraphqlQuery } from "./types.ts" */

const EARLIER_REVIEWS = `
  query EarlierReviews($owner: String!, $name: String!, $number: Int!, $context: String!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        commits(last: 100) {
          nodes { commit { ...Review } }
        }
        timelineItems(last: 100, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
          nodes { ... on HeadRefForcePushedEvent { beforeCommit { ...Review } } }
        }
      }
    }
  }
  fragment Review on Commit {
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
 * The statuses of the other commits of a pull request, also of commits that a
 * force-push replaced, newest first.
 *
 * @param {{ graphql: GraphqlQuery, repository: string, number: number, headSha: string, context: string, statusWriterId: number }} params
 * @returns {Promise<{ statuses: EarlierStatus[], isComplete: boolean }>} incomplete when GitHub no longer has a replaced commit
 */
export async function readEarlierStatuses(params) {
  const { graphql, repository, number, headSha, context, statusWriterId } = params;
  const [owner, name] = repository.split("/");
  const data = await graphql(EARLIER_REVIEWS, { owner, name, number, context });
  const { commits, timelineItems } = data.repository.pullRequest;
  const replaced = timelineItems.nodes.map(({ beforeCommit }) => beforeCommit);
  const found = [...commits.nodes.map(({ commit }) => commit), ...replaced].flatMap(
    (commit) => commit ?? [],
  );
  const statuses = found
    .filter(({ oid }) => oid !== headSha)
    .flatMap(({ status }) => status?.context ?? [])
    .filter(({ creator }) => creator?.databaseId === statusWriterId)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { statuses, isComplete: replaced.every(Boolean) };
}
