/**
 * Actual CI gate workflow allowlist for `merge_group` eviction telemetry.
 * Excludes non-gating helper workflows such as `pr-automerge-dependabot-queue`.
 */

export const MERGE_QUEUE_GATE_WORKFLOWS: ReadonlySet<string> = new Set([
  "pr-require-checks",
  "pr-check-managed-files",
  "factory-checks",
  "ci",
  "ci-status",
  "checks",
  "pr-checks",
  "build",
  "test",
]);

const MERGE_QUEUE_EVICTION_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "startup_failure",
]);

export function isMergeQueueGateWorkflow(stem: string): boolean {
  const normalized = stem
    .trim()
    .toLowerCase()
    .replace(/\.ya?ml$/iu, "");
  return MERGE_QUEUE_GATE_WORKFLOWS.has(normalized);
}

export function isMergeQueueEvictionConclusion(conclusion: unknown): boolean {
  const norm =
    typeof conclusion === "string" ? conclusion.trim().toLowerCase() : "";
  return MERGE_QUEUE_EVICTION_CONCLUSIONS.has(norm);
}
