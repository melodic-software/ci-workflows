import {
  evaluateWorkEligibility,
  extractBlockedByBodyRefs,
  hasBlockedLabel,
  resolveOpenSubIssuesCount,
} from "#automation-core/capabilities/work-admission";
import { asWorkItemId } from "#automation-core/types";

import {
  readIssueField,
  readIssuePriority,
  readIssueSize,
  readLabelNames,
  UNREAD_COMMENTS,
} from "./automation-work-markers.mjs";

function addGqlBlockedByNodes(gqlBlockedByNodes, ids, openIds, closedIds) {
  if (!Array.isArray(gqlBlockedByNodes)) return;
  for (const node of gqlBlockedByNodes) {
    const depNum = Number(node?.number);
    if (!Number.isSafeInteger(depNum) || depNum <= 0) continue;
    const id = String(depNum);
    ids.add(id);
    if (String(node?.state || "").toUpperCase() === "CLOSED") {
      closedIds.add(id);
    } else {
      openIds.add(id);
    }
  }
}

export function collectIssueDependencies(body, labels, gqlBlockedByNodes, openIssueNumbers) {
  const ids = new Set();
  const openIds = new Set();
  const closedIds = new Set();

  addGqlBlockedByNodes(gqlBlockedByNodes, ids, openIds, closedIds);
  for (const id of extractBlockedByBodyRefs(body)) {
    ids.add(id);
    if (!closedIds.has(id) && (openIssueNumbers === null || openIssueNumbers.has(id))) {
      openIds.add(id);
    }
  }

  return {
    blockedByIds: [...ids],
    blockedByCount: openIds.size > 0 ? openIds.size : hasBlockedLabel(labels) ? 1 : 0,
  };
}

export function readOpenSubIssuesCount(item) {
  return resolveOpenSubIssuesCount({
    openSubIssuesCount: item?.openSubIssuesCount,
    subIssuesSummary: item?.subIssuesSummary,
  });
}

export function readParentIssue(item) {
  const parent = item?.parent;
  const number = Number(parent?.number);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const repository = String(parent?.repository?.nameWithOwner || "").trim();
  return {
    number,
    title: String(parent?.title || "").trim(),
    ...(repository ? { repository } : {}),
    ...(typeof parent?.body === "string" ? { body: parent.body } : {}),
  };
}

export const toWorkItemIds = (numbers) => new Set([...numbers].map((id) => asWorkItemId(id)));

/** Reads one issue node of the open issues query into a work item. */
export function readQueuedItem(node, { statusField, openIssueNumbers }) {
  const labels = readLabelNames(node.labels?.nodes);
  return {
    number: node.number,
    state: "open",
    workStatus: readIssueField(node, statusField.toLowerCase()),
    labels,
    size: readIssueSize(node, labels),
    priority: readIssuePriority(node, labels),
    deps: collectIssueDependencies(node.body, labels, node.blockedBy?.nodes, openIssueNumbers),
    openSubIssuesCount: readOpenSubIssuesCount(node),
    parent: readParentIssue(node),
  };
}

function toEligibilityFailure(latestFailure) {
  if (!latestFailure) return null;
  if (latestFailure === UNREAD_COMMENTS) {
    return { failureClass: "unread-comments", attempt: 0, unreadComments: true };
  }
  return latestFailure;
}

export function judgeWorkItem(item, { policyConfig, requiredWorkStatus, openIds, nowMs }) {
  const { workStatus, size, deps } = item;
  return evaluateWorkEligibility(
    {
      workItemId: asWorkItemId(String(item.number)),
      state: item.state,
      priority: item.priority,
      labels: item.labels,
      ...(workStatus ? { workStatus } : {}),
      ...(size ? { size } : {}),
      ...item.dispatch,
      blockedByIds: deps.blockedByIds.map((id) => asWorkItemId(id)),
      blockedByCount: deps.blockedByCount,
      openSubIssuesCount: item.openSubIssuesCount,
      latestFailure: toEligibilityFailure(item.latestFailure),
    },
    {
      policy: {
        ...policyConfig.workAdmission,
        enabled: true,
        statusField: policyConfig.statusField,
        ...(requiredWorkStatus ? { requiredWorkStatus } : {}),
      },
      ...(requiredWorkStatus ? { readyLabels: [requiredWorkStatus] } : {}),
      openIds,
      nowMs,
    },
  );
}

export function toCandidate(item) {
  const { workStatus, size, parent, deps } = item;
  return {
    number: item.number,
    state: item.state,
    priority: item.priority,
    labels: item.labels,
    ...(workStatus ? { workStatus } : {}),
    ...(size ? { size } : {}),
    ...item.dispatch,
    blockedByIds: deps.blockedByIds,
    blockedByCount: deps.blockedByCount,
    openSubIssuesCount: item.openSubIssuesCount,
    ...(parent ? { parent } : {}),
  };
}
