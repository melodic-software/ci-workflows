import { MERGE_HOLD_LABELS } from "#shared/kernel/index.ts";

const SESSION_OWNED_LABEL = "session-owned";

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
  return hasHumanHoldLabel(labels, [SESSION_OWNED_LABEL, ...extraHoldLabels]);
}
