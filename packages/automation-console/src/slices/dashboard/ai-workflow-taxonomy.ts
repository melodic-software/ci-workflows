/**
 * Auxiliary AI eval and scheduled maintenance workflow classification for `slices/dashboard`.
 * Kept separate from the 7 core automation lifecycle stages so stage-count invariants stay intact.
 */

export const AI_AUXILIARY_WORKFLOW_CATEGORIES: Readonly<
  Record<string, "evals" | "maintenance">
> = Object.freeze({
  "pr-run-plugin-evals": "evals",
  "upstream-apply-changelog": "maintenance",
  "run-mutation-tests": "maintenance",
  "mutation-testing": "maintenance",
  "tidy-code": "maintenance",
  "code-tidying": "maintenance",
  "scan-architecture": "maintenance",
  "architecture-scanning": "maintenance",
  "measure-skill-edit": "maintenance",
  "file-demotion-issues": "maintenance",
  "analyze-telemetry": "maintenance",
  "telemetry-analysis": "maintenance",
});

/**
 * Resolve an auxiliary AI eval or scheduled maintenance workflow's category without
 * perturbing the 7 core automation lifecycle stages.
 */
export function resolveAiWorkflowCategory(
  stage: string,
  lane: string,
): "evals" | "maintenance" | null {
  const normLane = lane.trim().toLowerCase();
  const normStage = stage.trim().toLowerCase();
  const byLane = AI_AUXILIARY_WORKFLOW_CATEGORIES[normLane];
  if (byLane) return byLane;
  const byStage = AI_AUXILIARY_WORKFLOW_CATEGORIES[normStage];
  if (byStage) return byStage;
  if (normStage === "evals" || normLane === "evals") return "evals";
  if (normStage === "maintenance" || normLane === "maintenance") {
    return "maintenance";
  }
  return null;
}
