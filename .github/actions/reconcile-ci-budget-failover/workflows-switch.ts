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

const PAUSE_ALERT_CODES: ReadonlySet<string> = new Set([
  ALERT_CODES.NON_SECRET_ROLES_PAUSED,
  ALERT_CODES.MANUAL_OVERRIDE_APPLIED,
]);

export interface LiveWorkflowsSwitch {
  readonly activeTierId?: string | undefined;
  readonly workflowsDisabled?: string | undefined;
}

// Why: GitHub expressions ignore case, so "True" stops the workflows too.
export function isWorkflowsSwitchOn(value: string | undefined): boolean {
  return value?.toLowerCase() === "true";
}

// Invariant: only the pause tier owns the switch. It never enters pause while a person has the switch on, so leaving pause may turn it off.
function resolveWorkflowsSwitch(
  policy: FailoverPolicy,
  live: LiveWorkflowsSwitch,
  nextTierId: string,
): WorkflowsSwitchChange | "held" {
  const pauseTierId = getPauseTier(policy).id;
  const isPaused = live.activeTierId === pauseTierId;
  const isOn = isWorkflowsSwitchOn(live.workflowsDisabled);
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
  if (workflowsSwitch === "turn-on") {
    return Object.freeze({ ...decision, workflowsSwitch, changed: true });
  }
  if (workflowsSwitch === "turn-off") {
    const enabledAlert = Object.freeze({
      severity: ALERT_SEVERITIES.INFO,
      code: ALERT_CODES.WORKFLOWS_ENABLED_AGAIN,
      message:
        "WORKFLOWS_DISABLED is off after this change (a dry run changes nothing). Turn it on by hand if you still need it.",
    });
    return Object.freeze({
      ...decision,
      workflowsSwitch,
      changed: true,
      alerts: Object.freeze([...decision.alerts, enabledAlert]),
    });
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
    overrideApplied: false,
    patches: Object.freeze([]),
    alerts: Object.freeze([
      ...decision.alerts.filter(({ code }) => !PAUSE_ALERT_CODES.has(code)),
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
