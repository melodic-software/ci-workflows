import {
  checkFailureMarker,
  DEFAULT_MAX_FAILURE_ATTEMPTS,
} from "#automation-core/capabilities/work-admission";
import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";

import { commentsSinceBuildLabel, parseFailureMarkers } from "./work-failure-markers.mjs";

const VALID_PRIOS = new Set(["critical", "high", "medium", "low"]);
export const UNREAD_COMMENTS = { failureClass: "unread-comments", attempt: 0 };

export function readIssueFieldValue(item, fieldName) {
  const field = (item?.issueFieldValues?.nodes || []).find(
    (node) =>
      String(node?.field?.name || "")
        .trim()
        .toLowerCase() === fieldName,
  );
  return String(field?.name || "").trim();
}

export function readIssueField(item, fieldName) {
  return readIssueFieldValue(item, fieldName).toLowerCase();
}

export function readIssuePriority(item, labels) {
  const labelVal = labels
    .find((l) => /^priority:\s*/iu.test(l))
    ?.replace(/^priority:\s*/iu, "")
    .trim()
    .toLowerCase();
  if (labelVal && VALID_PRIOS.has(labelVal)) return labelVal;
  const fieldVal = readIssueField(item, "priority");
  return VALID_PRIOS.has(fieldVal) ? fieldVal : "none";
}

export function readIssueSize(item, labels) {
  const fieldVal = readIssueField(item, "size");
  if (fieldVal) return fieldVal;
  const labelVal = labels
    .find((l) => /^size:\s*/iu.test(l))
    ?.replace(/^size:\s*/iu, "")
    .trim()
    .toLowerCase();
  return labelVal || "";
}

export function readLabelNames(labels) {
  return (labels || [])
    .map((label) => (typeof label === "string" ? label : label?.name || ""))
    .filter(Boolean);
}

export function readIssueState(issue) {
  return String(issue.state || "open")
    .trim()
    .toLowerCase() === "closed"
    ? "closed"
    : "open";
}

function latestCooldown(markers) {
  let latest;
  let deadline = Number.NEGATIVE_INFINITY;
  for (const marker of markers) {
    const time = Date.parse(marker.nextAfter);
    if (time >= deadline) {
      deadline = time;
      latest = marker;
    }
  }
  return latest;
}

export function parseLatestFailureMarker(commentNodes, issue) {
  const markers = parseFailureMarkers(
    commentsSinceBuildLabel(commentNodes, issue?.labelEvents?.nodes)
      .filter((node) => isTrustedAutomationBotComment(node))
      .map((node) => node.body),
  );
  const newest = markers.at(-1);
  if (!newest) return null;
  const attempt = markers.reduce((max, marker) => Math.max(max, marker.attempt), 0);
  const cooldown = latestCooldown(markers);
  const nextAfter = cooldown?.nextAfter ?? "";
  const lastMaxTurns = markers.findLast((marker) => marker.failureClass === "max-turns");
  if (lastMaxTurns) {
    return {
      failureClass: lastMaxTurns.failureClass,
      attempt,
      nextAfter,
      maxTurnsNextAfter: lastMaxTurns.nextAfter,
    };
  }
  const lastFailure = markers.findLast((marker) => marker.failureClass !== "rate-limit");
  const active = attempt < DEFAULT_MAX_FAILURE_ATTEMPTS && cooldown?.failureClass;
  return {
    failureClass: active || lastFailure?.failureClass || newest.failureClass,
    attempt,
    nextAfter,
  };
}

export function getCandidateSkipReason({ size, latestFailure, nowMs }) {
  if (size === "large") {
    return "Size is 'large' (excluded from automatic slot allocation; split into smaller work items)";
  }
  if (!latestFailure) return "";
  if (latestFailure === UNREAD_COMMENTS) {
    return "not all of its comments could be read";
  }
  return checkFailureMarker(latestFailure, nowMs)?.reason ?? "";
}
