export function resolvePublishEnv(rawEnv) {
  const merged = { ...rawEnv };
  const raw = String(rawEnv.OPTIONS_JSON || "").trim();
  if (!raw) return merged;
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPTIONS_JSON must be a JSON object");
  }
  const map = [
    ["selected-issue", "SELECTED_ISSUE"],
    ["slot-id", "SLOT_ID"],
    ["artifact-name", "ARTIFACT_NAME"],
    ["output-dir", "OUTPUT_DIR"],
    ["pushed", "PUSHED"],
    ["branch", "BRANCH"],
    ["default-branch", "DEFAULT_BRANCH"],
    ["normalized-body-file", "NORMALIZED_BODY_FILE"],
    ["summary-payload", "SUMMARY_PAYLOAD"],
    ["resolve-outcome", "RESOLVE_OUTCOME"],
    ["resolve-failure-class", "RESOLVE_FAILURE_CLASS"],
    ["push-work-result", "PUSH_WORK_RESULT"],
    ["push-rejected-reason", "PUSH_REJECTED_REASON"],
    ["patch-kind", "PATCH_KIND"],
    ["patch-artifact", "PATCH_ARTIFACT"],
    ["wip-branch-sha", "WIP_BRANCH_SHA"],
    ["harness-problems", "HARNESS_PROBLEMS"],
    ["harness-problems-json", "HARNESS_PROBLEMS_JSON"],
  ];
  for (const [optKey, envKey] of map) {
    if (
      (merged[envKey] === undefined || merged[envKey] === "") &&
      Object.hasOwn(parsed, optKey) &&
      parsed[optKey] !== undefined &&
      parsed[optKey] !== null
    ) {
      merged[envKey] = String(parsed[optKey]);
    }
  }
  return merged;
}
