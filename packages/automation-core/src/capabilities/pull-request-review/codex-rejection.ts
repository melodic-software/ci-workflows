import type { CodexFallbackStageDecision } from "./codex-fallback.ts";

const REJECTION_CATEGORIES = Object.freeze([
  ["commit_sha mismatch", "it is for another commit"],
  ["is not completed", "it is not finished"],
  ["has_unresolved_findings is", "its findings are not known to be clear"],
  ["older than the base change", "it may predate the latest base change"],
  ["stage state is null", "it has no result for this review"],
] as const);

/**
 * Say in a few words why an existing Codex result did not stand in for a lane.
 * Empty when Codex left no result at all.
 */
export function describeCodexRejection(
  decision: Pick<
    CodexFallbackStageDecision,
    "satisfied" | "commentId" | "reason"
  >,
): string {
  if (decision.satisfied || decision.commentId === null) return "";
  const category = REJECTION_CATEGORIES.find(([needle]) =>
    decision.reason.includes(needle),
  );
  return `Codex result not used: ${category?.[1] ?? "it could not be read"}`;
}
