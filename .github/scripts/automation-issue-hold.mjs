import { isTrustedAuthor, isUntrustedFeedbackBody } from "./automation-work-comments.mjs";

export const ISSUE_CHANGES_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { title body bodyText lastEditedAt issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } timelineItems(last: 100, itemTypes: [ISSUE_FIELD_ADDED_EVENT, ISSUE_FIELD_CHANGED_EVENT, RENAMED_TITLE_EVENT]) { nodes { __typename ... on IssueFieldAddedEvent { createdAt actor { __typename } value issueField { ... on IssueFieldSingleSelect { name } } } ... on IssueFieldChangedEvent { createdAt actor { __typename } newValue issueField { ... on IssueFieldSingleSelect { name } } } ... on RenamedTitleEvent { createdAt } } } } } }";

const normalize = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();

const isWorkStatusEvent = (event, statusFieldNorm) =>
  (event?.__typename === "IssueFieldAddedEvent" ||
    event?.__typename === "IssueFieldChangedEvent") &&
  normalize(event.issueField?.name) === statusFieldNorm;

const isMarkedReady = (event, statusFieldNorm) =>
  isWorkStatusEvent(event, statusFieldNorm) &&
  normalize(event?.value ?? event?.newValue) === "agent-ready";

const findReadyMarkAfter = (events, statusFieldNorm, afterIndex) => {
  for (let i = events.length - 1; i > afterIndex; i -= 1) {
    const event = events[i];
    if (isMarkedReady(event, statusFieldNorm) && event.actor?.__typename === "User") {
      return event;
    }
  }
  return undefined;
};

const readCurrentWorkStatus = (issue, statusFieldNorm) => {
  const nodes = issue?.issueFieldValues?.nodes;
  if (!Array.isArray(nodes)) return null;
  const match = nodes.find((node) => normalize(node?.field?.name) === statusFieldNorm);
  return normalize(match?.name);
};

const RELEASE = "to release it, a person sets Work status to another value and back to agent-ready";

function reasonToHold(issue, statusField = "Work status") {
  if (!issue) return "its changes could not be read";
  const statusFieldNorm = normalize(statusField) || "work status";
  const currentStatus = readCurrentWorkStatus(issue, statusFieldNorm);
  if (currentStatus !== null && currentStatus !== "agent-ready") {
    return `its current ${statusField} is '${currentStatus || "unset"}' instead of agent-ready; ${RELEASE}`;
  }
  const nodes = Array.isArray(issue.timelineItems?.nodes) ? issue.timelineItems.nodes : [];
  const latestStatusEvent = nodes.findLast((event) => isWorkStatusEvent(event, statusFieldNorm));
  if (latestStatusEvent && !isMarkedReady(latestStatusEvent, statusFieldNorm)) {
    const latestValue = normalize(latestStatusEvent.value ?? latestStatusEvent.newValue);
    return `its ${statusField} moved to '${latestValue || "unset"}' after being marked ready; ${RELEASE}`;
  }
  const lastNonReadyIndex = nodes.findLastIndex(
    (event) => isWorkStatusEvent(event, statusFieldNorm) && !isMarkedReady(event, statusFieldNorm),
  );
  const mark = findReadyMarkAfter(nodes, statusFieldNorm, lastNonReadyIndex);
  if (!mark) {
    return `no person's change of its ${statusField} to agent-ready was found; ${RELEASE}`;
  }
  const changes = [
    issue.lastEditedAt,
    ...nodes
      .filter((event) => event?.__typename === "RenamedTitleEvent")
      .map((event) => event.createdAt),
  ];
  return changes.some((at) => at && Date.parse(at) >= Date.parse(mark.createdAt))
    ? `its title or body changed after it was marked ready; ${RELEASE}`
    : "";
}

export async function readIssueHold({
  github,
  repo,
  number,
  author,
  association,
  body,
  trustedList,
  statusField = "Work status",
}) {
  if (!isUntrustedFeedbackBody(body) && isTrustedAuthor(author, association, trustedList)) {
    return { reason: "" };
  }
  const data =
    typeof github?.graphql === "function"
      ? await github.graphql(ISSUE_CHANGES_QUERY, {
          owner: repo.owner,
          repo: repo.repo,
          number,
        })
      : null;
  const current = data?.repository?.issue;
  return { reason: reasonToHold(current, statusField), current };
}
