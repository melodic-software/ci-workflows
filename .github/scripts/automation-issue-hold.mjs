import { isTrustedAuthor } from "./automation-work-comments.mjs";

export const ISSUE_CHANGES_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { title body lastEditedAt timelineItems(last: 100, itemTypes: [ISSUE_FIELD_ADDED_EVENT, ISSUE_FIELD_CHANGED_EVENT, RENAMED_TITLE_EVENT]) { nodes { __typename ... on IssueFieldAddedEvent { createdAt value issueField { ... on IssueFieldSingleSelect { name } } } ... on IssueFieldChangedEvent { createdAt newValue issueField { ... on IssueFieldSingleSelect { name } } } ... on RenamedTitleEvent { createdAt } } } } } }";

const isMarkedReady = (event) =>
  (event?.value ?? event?.newValue) === "agent-ready" &&
  String(event.issueField?.name || "").toLowerCase() === "work status";

/** Why changes to an issue need a person's look before it runs; empty when they don't. */
function reasonToHold(issue) {
  if (!issue) return "its changes could not be read";
  const events = issue.timelineItems?.nodes ?? [];
  const readyAt = events.findLast(isMarkedReady)?.createdAt;
  if (!readyAt) return "nothing records when it was marked ready";
  const changes = [
    issue.lastEditedAt,
    ...events
      .filter((event) => event?.__typename === "RenamedTitleEvent")
      .map((event) => event.createdAt),
  ];
  return changes.some((at) => at && Date.parse(at) >= Date.parse(readyAt))
    ? "its title or body changed after it was marked ready; mark it ready again to release it"
    : "";
}

/**
 * Checks an outsider's issue for changes since it was marked ready. Issues by
 * owners, members and our own lanes are never held. `current` is the text the
 * answer holds for.
 */
export async function readIssueHold({
  github,
  repo,
  number,
  author,
  association,
}) {
  if (isTrustedAuthor(author, association)) return { reason: "" };
  const data =
    typeof github?.graphql === "function"
      ? await github.graphql(ISSUE_CHANGES_QUERY, {
          owner: repo.owner,
          repo: repo.repo,
          number,
        })
      : null;
  const current = data?.repository?.issue;
  return { reason: reasonToHold(current), current };
}
