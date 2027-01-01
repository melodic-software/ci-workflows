import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

import {
  loadTrustedList,
  trustedListPath,
} from "../actions/check-trusted-trigger/trusted-actors.mjs";
import {
  isLanesApp,
  isTrustedAuthor,
  isTrustedPerson,
  isUntrustedFeedbackBody,
} from "./automation-work-comments.mjs";
import { readLabelNames } from "./automation-work-markers.mjs";
import { latestBuildLabelEvent } from "./work-failure-markers.mjs";

export const ISSUE_CHANGES_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { title body bodyText lastEditedAt labels(first: 100) { nodes { name } } timelineItems(last: 100, itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) { nodes { __typename ... on LabeledEvent { createdAt label { name } actor { __typename login ... on User { databaseId } ... on Bot { databaseId } } } ... on RenamedTitleEvent { createdAt } } } } } }";

const NOT_HELD = { code: "", reason: "" };
const UNREAD = { code: "changes-unread", reason: "its changes could not be read" };
const RELEASE = `to release it, a person on the list of trusted accounts removes the label ${RUN_IMPLEMENT_LABEL} and adds it again`;

export function requireTrustedList(env) {
  try {
    return loadTrustedList(trustedListPath(env, env.TRUSTED_ACTORS_PATH));
  } catch (cause) {
    throw new Error(`The list of trusted accounts could not be read: ${cause.message}`, { cause });
  }
}

export const isTrustedText = ({ author, association, body }, trustedList) =>
  !isUntrustedFeedbackBody(body) && isTrustedAuthor(author, association, trustedList);

function isUnchangedSince(orderedAt, { lastEditedAt, timelineItems }) {
  const renames = timelineItems.nodes.filter((event) => event?.__typename === "RenamedTitleEvent");
  return [lastEditedAt, ...renames.map(({ createdAt }) => createdAt)]
    .filter((changedAt) => changedAt !== null)
    .every((changedAt) => Date.parse(changedAt) < orderedAt);
}

function reasonToHold(issue, trustedList) {
  if (!readLabelNames(issue.labels?.nodes).includes(RUN_IMPLEMENT_LABEL)) {
    return `it has no ${RUN_IMPLEMENT_LABEL} label`;
  }
  const order = latestBuildLabelEvent(issue.timelineItems?.nodes);
  if (!isTrustedPerson(order?.actor, undefined, trustedList)) {
    return `no person on the list of trusted accounts was the last to add its ${RUN_IMPLEMENT_LABEL} label`;
  }
  const orderedAt = Date.parse(order.createdAt);
  if (Number.isNaN(orderedAt)) return `the time of its ${RUN_IMPLEMENT_LABEL} label is unknown`;
  return isUnchangedSince(orderedAt, issue)
    ? ""
    : `its title or body changed after its ${RUN_IMPLEMENT_LABEL} label was added`;
}

async function readIssueChanges({ github, repo, number }) {
  if (typeof github?.graphql !== "function") return undefined;
  const data = await github.graphql(ISSUE_CHANGES_QUERY, { ...repo, number });
  return data?.repository?.issue;
}

export async function readIssueHold(issue) {
  const { trustedList } = issue;
  if (isTrustedText(issue, trustedList)) return NOT_HELD;
  const current = await readIssueChanges(issue);
  if (!current) return UNREAD;
  const reason = reasonToHold(current, trustedList);
  return reason
    ? { code: "held-for-person", reason: `${reason}; ${RELEASE}`, current }
    : { ...NOT_HELD, current };
}

export async function readOrderHold(issue) {
  const { trustedList } = issue;
  if (!isTrustedText(issue, trustedList)) return readIssueHold(issue);
  const current = await readIssueChanges(issue);
  if (!current) return UNREAD;
  const actor = latestBuildLabelEvent(current.timelineItems?.nodes)?.actor;
  return isTrustedPerson(actor, undefined, trustedList) || isLanesApp(actor, trustedList)
    ? NOT_HELD
    : {
        code: "untrusted-order",
        reason: `neither a trusted person nor our own GitHub App was the last to add its ${RUN_IMPLEMENT_LABEL} label; ${RELEASE}`,
      };
}
