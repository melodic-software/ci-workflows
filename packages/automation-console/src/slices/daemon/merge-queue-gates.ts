/**
 * Denylist of known non-gating `merge_group` helper workflows excluded from
 * merge-queue eviction telemetry so any repository's custom `merge_group`
 * CI gate workflow (`lint`, `validate`, `e2e`, `pr-check-managed-files`, etc.)
 * is tracked automatically.
 */

export const MERGE_QUEUE_NON_GATING_WORKFLOWS: ReadonlySet<string> = new Set([
  "pr-automerge-dependabot-queue",
  "pr-automerge-dependabot",
  "automerge-dependabot-queue",
  "automerge-dependabot",
]);

const MERGE_QUEUE_EVICTION_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "startup_failure",
]);

export function isMergeQueueGateWorkflow(stem: string): boolean {
  if (typeof stem !== "string") return false;
  const base = stem.trim().replaceAll("\\", "/").split("/").pop() ?? "";
  const normalized = base.toLowerCase().replace(/\.ya?ml$/iu, "");
  if (normalized === "") return false;
  return !MERGE_QUEUE_NON_GATING_WORKFLOWS.has(normalized);
}

export function isMergeQueueEvictionConclusion(conclusion: unknown): boolean {
  const norm =
    typeof conclusion === "string" ? conclusion.trim().toLowerCase() : "";
  return MERGE_QUEUE_EVICTION_CONCLUSIONS.has(norm);
}
