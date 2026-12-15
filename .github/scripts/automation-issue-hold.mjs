import { createHash } from "node:crypto";
import { isTrustedAuthor } from "./automation-work-comments.mjs";

export const ISSUE_CHANGES_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { title body bodyText lastEditedAt comments(last: 100) { nodes { author { __typename ... on Bot { databaseId } } lastEditedAt body } } timelineItems(last: 100, itemTypes: [ISSUE_FIELD_ADDED_EVENT, ISSUE_FIELD_CHANGED_EVENT, RENAMED_TITLE_EVENT]) { pageInfo { hasPreviousPage } nodes { __typename ... on IssueFieldAddedEvent { createdAt actor { __typename } value issueField { ... on IssueFieldSingleSelect { name } } } ... on IssueFieldChangedEvent { createdAt actor { __typename } newValue issueField { ... on IssueFieldSingleSelect { name } } } ... on RenamedTitleEvent { createdAt } } } } } }";

const normalize = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();

const isMarkedReady = (event) =>
  normalize(event?.value ?? event?.newValue) === "agent-ready" &&
  normalize(event.issueField?.name) === "work status";

const isByPerson = (event) => event.actor?.__typename === "User";

/** A person's last mark counts, or a bot's first: a bot can't approve a later change. */
function findReadyMark({ nodes, pageInfo }) {
  const marks = nodes.filter(isMarkedReady);
  return (
    marks.findLast(isByPerson) ??
    (pageInfo.hasPreviousPage ? undefined : marks[0])
  );
}

const LANES_BOT_ID = 337595936; // magic-id: allow melodic-automation-lanes[bot] user ID (https://github.com/melodic-software/standards/blob/main/components/no-magic-ids/check-no-magic-ids.mjs)
const RECORD_MARKER = "<!-- issue-admission-record -->\n";
const sha256 = (text) =>
  createHash("sha256")
    .update(String(text ?? ""))
    .digest("hex");

/** Whether our lanes' own account recorded admitting the issue with its current title and body. */
const isRecorded = ({ title, body, comments }) =>
  (comments?.nodes ?? []).some((comment) => {
    if (
      comment?.author?.__typename !== "Bot" ||
      comment.author.databaseId !== LANES_BOT_ID ||
      comment.lastEditedAt ||
      !comment.body?.startsWith(RECORD_MARKER)
    ) {
      return false;
    }
    try {
      const record = JSON.parse(comment.body.slice(RECORD_MARKER.length));
      return (
        record.v === 1 &&
        record.title_sha256 === sha256(title) &&
        record.body_sha256 === sha256(body)
      );
    } catch {
      return false;
    }
  });

const RELEASE =
  "to release it, a person sets Work status to another value and back to agent-ready";

/** Why changes to an issue need a person's look before it runs; empty when they don't. */
function reasonToHold(issue) {
  if (!issue) return "its changes could not be read";
  const mark = findReadyMark(issue.timelineItems);
  if (!mark) {
    return "nothing records when its Work status was set to agent-ready";
  }
  if (!isByPerson(mark) && !isRecorded(issue)) {
    return `a bot marked it ready and no admission record matches its title and body; ${RELEASE}`;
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
