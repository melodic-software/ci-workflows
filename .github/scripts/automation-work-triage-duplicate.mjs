const DUPLICATE_ISSUES_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!, $original: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { id timelineItems(itemTypes: [REOPENED_EVENT]) { totalCount } } original: issue(number: $original) { id } } }";

const CLOSE_DUPLICATE_MUTATION =
  "mutation($issueId: ID!, $duplicateIssueId: ID!, $isSuggestion: Boolean!, $confidence: IssueEventConfidenceLevel!, $rationale: String!) { closeIssue(input: { issueId: $issueId, stateReason: DUPLICATE, duplicateIssueId: $duplicateIssueId, isSuggestion: $isSuggestion, confidence: $confidence, rationale: $rationale }) { issue { state stateReason } } }";

const MAX_RATIONALE_LENGTH = 280;

export async function recordDuplicate({ github, context, env, issueNumber }, duplicate) {
  if (duplicate.number === issueNumber) {
    throw new Error(
      `Issue #${issueNumber} was called a duplicate of itself. Fix: run triage again.`,
    );
  }
  const { repository } = await github.graphql(DUPLICATE_ISSUES_QUERY, {
    ...context.repo,
    number: issueNumber,
    original: duplicate.number,
  });
  const { issue, original } = repository;
  const isCertain = duplicate.confidence === "high";
  const mayClose = env.HELD !== "true" && issue.timelineItems.totalCount === 0;
  const isSuggestion = !(isCertain && mayClose);
  const confidence = isCertain && isSuggestion ? "medium" : duplicate.confidence;
  const { closeIssue } = await github.graphql(CLOSE_DUPLICATE_MUTATION, {
    issueId: issue.id,
    duplicateIssueId: original.id,
    isSuggestion,
    confidence: confidence.toUpperCase(),
    rationale: duplicate.reason.slice(0, MAX_RATIONALE_LENGTH),
  });
  const isClosed = closeIssue.issue.state === "CLOSED";
  if (!isSuggestion && !isClosed) {
    throw new Error(
      `GitHub did not close issue #${issueNumber} as a duplicate of #${duplicate.number}. Fix: run this job again.`,
    );
  }
  return isClosed;
}
