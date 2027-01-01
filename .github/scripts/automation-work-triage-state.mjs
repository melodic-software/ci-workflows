import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";
import { hasIssueHoldLabel } from "#automation-core/work-tracking";

import { readRequestId } from "./action-required.mjs";

const TRIAGE_STATE_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { lastEditedAt pinnedIssueComment { issueComment { fullDatabaseId body author { __typename login } } } timelineItems(last: 100, itemTypes: [ISSUE_FIELD_ADDED_EVENT, ISSUE_FIELD_CHANGED_EVENT, UNLABELED_EVENT]) { nodes { __typename ... on IssueFieldAddedEvent { createdAt actor { __typename login } issueField { ... on IssueFieldSingleSelect { name } } } ... on IssueFieldChangedEvent { createdAt actor { __typename login } issueField { ... on IssueFieldSingleSelect { name } } } ... on UnlabeledEvent { createdAt label { name } } } } } } }";

const TRIAGE_FIELDS = new Set(["priority", "size"]);

const latestOf = (times) =>
  times
    .filter(Boolean)
    .toSorted((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1) ?? "";

const isTriageResult = ({ actor, issueField }) =>
  TRIAGE_FIELDS.has(issueField?.name?.toLowerCase()) &&
  isTrustedAutomationBotComment({ author: actor });

const isEndOfHold = ({ label }) => label !== undefined && hasIssueHoldLabel([label.name]);

const timesOf = (events) => events.map(({ createdAt }) => createdAt);

const isPerson = (actor) => (actor?.__typename ?? actor?.type) === "User";

function listAnswerTimes(comments) {
  return comments.flatMap(({ author, user, editor, createdAt, created_at, lastEditedAt }) => [
    isPerson(author ?? user) && (createdAt ?? created_at),
    isPerson(editor ?? author ?? user) && lastEditedAt,
  ]);
}

export async function readTriageState({ github, context, issueNumber, comments }) {
  const { repository } = await github.graphql(TRIAGE_STATE_QUERY, {
    ...context.repo,
    number: issueNumber,
  });
  const { lastEditedAt, pinnedIssueComment, timelineItems } = repository.issue;
  const events = timelineItems.nodes;
  return {
    triagedAt: latestOf(timesOf(events.filter(isTriageResult))),
    changedAt: latestOf([
      lastEditedAt,
      ...timesOf(events.filter(isEndOfHold)),
      ...listAnswerTimes(comments),
    ]),
    isAnswerAwaited: readRequestId(pinnedIssueComment) !== undefined,
  };
}
