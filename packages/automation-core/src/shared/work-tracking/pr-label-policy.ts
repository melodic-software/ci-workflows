export type PrLaneAction = "reviewOnPush" | "reviewOnUnlabel" | "unblock" | "merge" | "contract";

export const PR_STOP_REASONS = Object.freeze({
  HELD: "hold-label-present",
  SESSION_OWNED: "session-owned-pr",
} as const);
export type PrStopReason = (typeof PR_STOP_REASONS)[keyof typeof PR_STOP_REASONS];

export const PR_LABELS = Object.freeze({
  DO_NOT_MERGE: "do-not-merge",
  NEEDS_HUMAN: "needs-human",
  NEEDS_SESSION: "needs-session",
  SESSION_OWNED: "session-owned",
} as const);

export interface PrLabelPolicy {
  readonly label: string;
  readonly blocks: readonly PrLaneAction[];
  readonly removalStartsReview: boolean;
  readonly stopReason: PrStopReason;
}

const holds = (
  label: string,
  blocks: readonly PrLaneAction[],
  { removalStartsReview = false, stopReason = PR_STOP_REASONS.HELD }: Partial<PrLabelPolicy> = {},
): PrLabelPolicy =>
  Object.freeze({ label, blocks: Object.freeze([...blocks]), removalStartsReview, stopReason });

export const PR_LABEL_POLICIES: readonly PrLabelPolicy[] = Object.freeze([
  holds(PR_LABELS.SESSION_OWNED, ["unblock"], { stopReason: PR_STOP_REASONS.SESSION_OWNED }),
  holds(
    PR_LABELS.DO_NOT_MERGE,
    ["reviewOnPush", "reviewOnUnlabel", "unblock", "merge", "contract"],
    { removalStartsReview: true },
  ),
  holds(PR_LABELS.NEEDS_HUMAN, ["unblock", "merge", "contract"], { removalStartsReview: true }),
  holds(PR_LABELS.NEEDS_SESSION, ["unblock", "merge"]),
  holds("needs-owner-decision", ["unblock", "merge"]),
  holds("security: outside-actor", ["unblock", "merge"]),
  holds("wip", ["unblock", "merge"]),
  holds("do-not-unblock", ["unblock"]),
  holds("no-auto-unblock", ["unblock"]),
]);

const normalizeLabel = (label: unknown): string => {
  const name =
    typeof label === "object" && label !== null ? (label as { name?: unknown }).name : label;
  return typeof name === "string" ? name.trim().toLowerCase() : "";
};

export function findBlockingPrLabel(labels: unknown, action: PrLaneAction): PrLabelPolicy | null {
  if (!Array.isArray(labels)) return null;
  const names = new Set(labels.map(normalizeLabel));
  return (
    PR_LABEL_POLICIES.find(({ label, blocks }) => blocks.includes(action) && names.has(label)) ??
    null
  );
}

export function doesLabelRemovalStartReview(label: unknown): boolean {
  const name = normalizeLabel(label);
  return PR_LABEL_POLICIES.some((policy) => policy.removalStartsReview && policy.label === name);
}

export const MERGE_HOLD_LABELS: readonly string[] = Object.freeze(
  PR_LABEL_POLICIES.filter(({ blocks }) => blocks.includes("merge")).map(({ label }) => label),
);
