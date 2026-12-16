import { isTrustedAuthor } from "./automation-work-comments.mjs";

export const ISSUE_CHANGES_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { title body bodyText lastEditedAt timelineItems(last: 100, itemTypes: [ISSUE_FIELD_ADDED_EVENT, ISSUE_FIELD_CHANGED_EVENT, RENAMED_TITLE_EVENT]) { pageInfo { hasPreviousPage } nodes { __typename ... on IssueFieldAddedEvent { createdAt actor { __typename } value issueField { ... on IssueFieldSingleSelect { name } } } ... on IssueFieldChangedEvent { createdAt actor { __typename } newValue issueField { ... on IssueFieldSingleSelect { name } } } ... on RenamedTitleEvent { createdAt } } } } } }";

const normalize = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();

const isMarkedReady = (event) =>
  normalize(event?.value ?? event?.newValue) === "agent-ready" &&
  normalize(event.issueField?.name) === "work status";

const isByPerson = (event) => event.actor?.__typename === "User";

/** A person's last mark counts, or a bot's first: a bot can't approve a later change. */
function findReadyAt({ nodes, pageInfo }) {
  const marks = nodes.filter(isMarkedReady);
  const mark =
    marks.findLast(isByPerson) ??
    (pageInfo.hasPreviousPage ? undefined : marks[0]);
  return mark?.createdAt;
}

/** Why changes to an issue need a person's look before it runs; empty when they don't. */
function reasonToHold(issue) {
  if (!issue) return "its changes could not be read";
  const readyAt = findReadyAt(issue.timelineItems);
  if (!readyAt) {
    return "nothing records when its Work status was set to agent-ready";
  }
  const changes = [
    issue.lastEditedAt,
    ...issue.timelineItems.nodes
      .filter((event) => event?.__typename === "RenamedTitleEvent")
      .map((event) => event.createdAt),
  ];
  return changes.some((at) => at && Date.parse(at) >= Date.parse(readyAt))
    ? "its title or body changed after it was marked ready; to release it, a person sets Work status to another value and back to agent-ready"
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
