import { isTrustedAuthor } from "./automation-work-comments.mjs";

export const ISSUE_CHANGES_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { title body bodyText lastEditedAt timelineItems(last: 100, itemTypes: [ISSUE_FIELD_ADDED_EVENT, ISSUE_FIELD_CHANGED_EVENT, RENAMED_TITLE_EVENT]) { nodes { __typename ... on IssueFieldAddedEvent { createdAt actor { __typename } value issueField { ... on IssueFieldSingleSelect { name } } } ... on IssueFieldChangedEvent { createdAt actor { __typename } newValue issueField { ... on IssueFieldSingleSelect { name } } } ... on RenamedTitleEvent { createdAt } } } } } }";

const normalize = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();

const isMarkedReady = (event) =>
  normalize(event?.value ?? event?.newValue) === "agent-ready" &&
  normalize(event.issueField?.name) === "work status";

/** The last time a person marked the issue ready: a bot can't approve a change. */
const findReadyMark = (events) =>
  events.findLast(
    (event) => isMarkedReady(event) && event.actor?.__typename === "User",
  );

const RELEASE =
  "to release it, a person sets Work status to another value and back to agent-ready";

/** Why changes to an issue need a person's look before it runs; empty when they don't. */
function reasonToHold(issue) {
  if (!issue) return "its changes could not be read";
  const mark = findReadyMark(issue.timelineItems.nodes);
  if (!mark) {
    return `no person's change of its Work status to agent-ready was found; ${RELEASE}`;
  }
  const changes = [
    issue.lastEditedAt,
    ...issue.timelineItems.nodes
      .filter((event) => event?.__typename === "RenamedTitleEvent")
      .map((event) => event.createdAt),
  ];
  return changes.some(
    (at) => at && Date.parse(at) >= Date.parse(mark.createdAt),
  )
    ? `its title or body changed after it was marked ready; ${RELEASE}`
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
  trustedList,
}) {
  if (isTrustedAuthor(author, association, trustedList)) return { reason: "" };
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
