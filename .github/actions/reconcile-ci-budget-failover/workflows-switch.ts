import { getPauseTier } from "./policy.ts";
import type { FailoverPolicy, WorkflowsSwitchChange } from "./types.ts";

export function resolveWorkflowsSwitchChange(
  policy: FailoverPolicy,
  previousTierId: string,
  nextTierId: string,
): WorkflowsSwitchChange {
  const pauseTierId = getPauseTier(policy).id;
  if (previousTierId === nextTierId) {
    return "keep";
  }
  if (nextTierId === pauseTierId) {
    return "turn-on";
  }
  return previousTierId === pauseTierId ? "turn-off" : "keep";
}
