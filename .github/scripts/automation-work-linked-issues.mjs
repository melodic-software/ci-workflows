const LINKED_ISSUES_QUERY = `query($owner: String!, $repo: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        closingIssuesReferences(first: 20) { nodes { number repository { nameWithOwner } } }
      }
    }
  }
}`;

export async function addLinkedIssues(github, repo, { openPullRequests, maxPages, retry }) {
  if (openPullRequests.length === 0 || typeof github?.graphql !== "function") {
    return openPullRequests;
  }
  const fullName = `${repo.owner}/${repo.repo}`.toLowerCase();
  const linked = new Map();
  let after = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const data = await retry(() =>
      github.graphql(LINKED_ISSUES_QUERY, { owner: repo.owner, repo: repo.repo, after }),
    );
    const { nodes, pageInfo } = data.repository.pullRequests;
    for (const { number, closingIssuesReferences } of nodes) {
      const ids = closingIssuesReferences.nodes
        .filter(({ repository }) => repository.nameWithOwner.toLowerCase() === fullName)
        .map((issue) => String(issue.number));
      linked.set(number, ids);
    }
    if (!pageInfo.hasNextPage) break;
    after = pageInfo.endCursor;
  }
  return openPullRequests.map((pr) => ({ ...pr, workItemIds: linked.get(pr.number) ?? [] }));
}
