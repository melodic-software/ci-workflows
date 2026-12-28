import { MERGE_HOLD_LABELS, PR_LABELS } from "./pr-label-policy.ts";

export function hasHumanHoldLabel(
  labels: readonly string[],
  extraHoldLabels: readonly string[] = [],
): boolean {
  const holdSet = new Set(
    [...MERGE_HOLD_LABELS, ...extraHoldLabels].map((label) => label.trim().toLowerCase()),
  );
  return labels.some((label) => holdSet.has(label.trim().toLowerCase()));
}

/** A local session's own pull request must still merge, so `session-owned` holds only issues. */
export function hasIssueHoldLabel(
  labels: readonly string[],
  extraHoldLabels: readonly string[] = [],
): boolean {
  return hasHumanHoldLabel(labels, [PR_LABELS.SESSION_OWNED, ...extraHoldLabels]);
}
