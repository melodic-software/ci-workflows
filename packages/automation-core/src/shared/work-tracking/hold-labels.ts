import { MERGE_HOLD_LABELS } from "#shared/kernel/index.ts";

/** Check whether an issue/PR carries a label that places automation on human hold. */
export function hasHumanHoldLabel(
  labels: readonly string[],
  extraHoldLabels: readonly string[] = [],
): boolean {
  const holdSet = new Set(
    [...MERGE_HOLD_LABELS, ...extraHoldLabels].map((label) =>
      label.trim().toLowerCase(),
    ),
  );
  return labels.some((label) => holdSet.has(label.trim().toLowerCase()));
}
