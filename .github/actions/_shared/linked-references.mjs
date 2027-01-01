const LINKED_ISSUES_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      closingIssuesReferences(first: 100) {
        totalCount
        nodes { id number state repository { nameWithOwner } }
      }
    }
  }
}`;

const LINKED_PULL_REQUESTS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      closedByPullRequestsReferences(first: 100, includeClosedPrs: true) {
        totalCount
        nodes {
          number
          state
          authorAssociation
          author { __typename login ... on User { databaseId } ... on Bot { databaseId } }
          headRepository { nameWithOwner }
          mergeCommit { oid }
          repository { nameWithOwner }
        }
      }
    }
  }
}`;

const MAX_IDS_PER_REQUEST = 100;

function requireEveryLink(connection, missing) {
  const nodes = connection?.nodes;
  if (!Array.isArray(nodes) || nodes.length !== connection.totalCount || nodes.includes(null)) {
    throw new Error(`GitHub did not return every ${missing}`);
  }
  return nodes;
}

export async function readLinkedIssues(ask, pullRequestIds) {
  const links = new Map();
  for (let start = 0; start < pullRequestIds.length; start += MAX_IDS_PER_REQUEST) {
    const ids = pullRequestIds.slice(start, start + MAX_IDS_PER_REQUEST);
    const data = await ask(LINKED_ISSUES_QUERY, { ids });
    for (const [index, id] of ids.entries()) {
      const connection = data?.nodes?.[index]?.closingIssuesReferences;
      links.set(id, requireEveryLink(connection, `issue linked to pull request ${id}`));
    }
  }
  return links;
}

export async function readLinkedPullRequests(github, { owner, repo, number }) {
  const data = await github.graphql(LINKED_PULL_REQUESTS_QUERY, { owner, repo, number });
  return requireEveryLink(
    data?.repository?.issue?.closedByPullRequestsReferences,
    `pull request linked to ${owner}/${repo}#${number}`,
  );
}

export function inRepository(links, fullName) {
  const wanted = fullName.toLowerCase();
  return links.filter(({ repository }) => repository.nameWithOwner.toLowerCase() === wanted);
}
