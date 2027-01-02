const MAX_LINKED_ISSUES = 100;
const LINKED_ISSUES_QUERY = `query($owner: String!, $repo: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        closingIssuesReferences(first: ${MAX_LINKED_ISSUES}) { totalCount nodes { number repository { nameWithOwner } } }
      }
    }
  }
}`;

function readAllNodes(number, { totalCount, nodes }) {
  if (totalCount <= MAX_LINKED_ISSUES) return nodes;
  throw new Error(
    `GitHub returned the first ${MAX_LINKED_ISSUES} of ${totalCount} linked issues of #${number}, so nobody can tell which issues are taken. Fix: link fewer issues to #${number}.`,
  );
}

export async function addLinkedIssues(github, repo, { openPullRequests, maxPages, retry }) {
  if (openPullRequests.length === 0 || typeof github?.graphql !== "function") {
    return openPullRequests;
  }
  const fullName = `${repo.owner}/${repo.repo}`.toLowerCase();
  const wanted = new Set(openPullRequests.map(({ number }) => number));
  const linked = new Map();
  let after = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const data = await retry(() =>
      github.graphql(LINKED_ISSUES_QUERY, { owner: repo.owner, repo: repo.repo, after }),
    );
    const { nodes: pullRequests, pageInfo } = data.repository.pullRequests;
    for (const { number, closingIssuesReferences } of pullRequests) {
      if (!wanted.has(number)) continue;
      const ids = readAllNodes(number, closingIssuesReferences)
        .filter((issue) => issue?.repository.nameWithOwner.toLowerCase() === fullName)
        .map((issue) => String(issue.number));
      linked.set(number, ids);
    }
    if (!pageInfo.hasNextPage) break;
    after = pageInfo.endCursor;
  }
  return openPullRequests.map((pr) => ({ ...pr, workItemIds: linked.get(pr.number) ?? [] }));
}
