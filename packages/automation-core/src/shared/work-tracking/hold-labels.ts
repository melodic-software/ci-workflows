import { MERGE_HOLD_LABELS } from "./pr-label-policy.ts";

const ISSUE_HOLD_LABELS: readonly string[] = Object.freeze([
  "session-owned",
  "do-not-merge",
  "needs-human",
  "needs-session",
  "needs-owner-decision",
  "security: outside-actor",
  "wip",
]);

function hasAnyLabel(labels: readonly string[], wanted: readonly string[]): boolean {
  const names = new Set(wanted.map((label) => label.trim().toLowerCase()));
  return labels.some((label) => names.has(label.trim().toLowerCase()));
}

export function hasHumanHoldLabel(
  labels: readonly string[],
  extraHoldLabels: readonly string[] = [],
): boolean {
  return hasAnyLabel(labels, [...MERGE_HOLD_LABELS, ...extraHoldLabels]);
}

/**
 * Issues have their own list, so a label that no longer holds a pull request still holds an issue.
 * A local session's own pull request must still merge, so `session-owned` holds only issues.
 */
export function hasIssueHoldLabel(
  labels: readonly string[],
  extraHoldLabels: readonly string[] = [],
): boolean {
  return hasAnyLabel(labels, [...ISSUE_HOLD_LABELS, ...extraHoldLabels]);
}
