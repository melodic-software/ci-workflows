import { findTierById, getPauseTier, getPrimaryTier } from "./policy.ts";
import {
  ALERT_CODES,
  ALERT_SEVERITIES,
  type FailoverDecision,
  type FailoverPolicy,
  REPOSITORY_ROUTING_STRATEGIES,
  type RepositoryOverrideDecision,
  type WorkflowsSwitchChange,
} from "./types.ts";

const HELD_BY_A_PERSON =
  "A person already turned WORKFLOWS_DISABLED on, so automatic runs cost nothing and the tier stays.";

export interface LiveWorkflowsSwitch {
  readonly activeTierId?: string | undefined;
  readonly workflowsDisabled?: string | undefined;
}

// Invariant: only the pause tier owns the switch. It never enters pause while a person has the switch on, so leaving pause may turn it off.
function resolveWorkflowsSwitch(
  policy: FailoverPolicy,
  live: LiveWorkflowsSwitch,
  nextTierId: string,
): WorkflowsSwitchChange | "held" {
  const pauseTierId = getPauseTier(policy).id;
  const isPaused = live.activeTierId === pauseTierId;
  const isOn = live.workflowsDisabled === "true";
  if (nextTierId !== pauseTierId) {
    return isPaused ? "turn-off" : "keep";
  }
  if (!isOn) {
    return "turn-on";
  }
  return isPaused ? "keep" : "held";
}

export function withWorkflowsSwitch(
  policy: FailoverPolicy,
  live: LiveWorkflowsSwitch,
  decision: FailoverDecision,
): FailoverDecision {
  if (decision.failClosed) {
    return decision;
  }
  const workflowsSwitch = resolveWorkflowsSwitch(policy, live, decision.nextTierId);
  if (workflowsSwitch === "keep") {
    return decision;
  }
  if (workflowsSwitch !== "held") {
    return Object.freeze({ ...decision, workflowsSwitch, changed: true });
  }
  const currentTier = findTierById(policy, decision.previousTierId) ?? getPrimaryTier(policy);
  const alert = Object.freeze({
    severity: ALERT_SEVERITIES.WARNING,
    code: ALERT_CODES.WORKFLOWS_ALREADY_DISABLED,
    message: HELD_BY_A_PERSON,
  });
  return Object.freeze({
    ...decision,
    nextTierId: currentTier.id,
    nextTierDisplayName: currentTier.displayName,
    changed: false,
    patches: Object.freeze([]),
    alerts: Object.freeze([
      ...decision.alerts.filter(({ code }) => code !== ALERT_CODES.NON_SECRET_ROLES_PAUSED),
      alert,
    ]),
  });
}

export function withRepositoryWorkflowsSwitch(
  policy: FailoverPolicy,
  live: LiveWorkflowsSwitch,
  decision: RepositoryOverrideDecision,
): RepositoryOverrideDecision {
  const isReleased = decision.strategy === REPOSITORY_ROUTING_STRATEGIES.INHERIT_ORG;
  if (decision.failClosed || isReleased) {
    return decision;
  }
  const workflowsSwitch = resolveWorkflowsSwitch(policy, live, decision.nextTierId);
  if (workflowsSwitch === "keep") {
    return decision;
  }
  if (workflowsSwitch !== "held") {
    return Object.freeze({ ...decision, workflowsSwitch, changed: true });
  }
  return Object.freeze({
    ...decision,
    nextTierId: decision.previousTierId,
    changed: false,
    patches: Object.freeze([]),
    errorMessage: HELD_BY_A_PERSON,
  });
}
