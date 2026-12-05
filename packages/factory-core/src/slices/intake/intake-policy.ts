/**
 * Pure intake triage policy:
 * - Governance-label boundary (`filterAllowedTriageLabels` strips protected labels).
 * - CONWIP & `.out-of-scope/` admission check (human issues, `main`-red bugs, and
 *   changelogs always bypass backpressure).
 */

import { isConwipBypassEligible } from "../../shared/conwip.ts";
import type { ScopeExclusionEntry } from "../../shared/policy-types.ts";
import { matchOutOfScopeProposal } from "../../shared/scope-filter.ts";

export const FORBIDDEN_GOVERNANCE_LABELS = Object.freeze([
  "agent-ready",
  "provenance: untrusted",
  "governance-managed",
] as const);

export const FORBIDDEN_GOVERNANCE_PREFIXES = Object.freeze([
  "work-class:",
  "status:",
  "merge-path:",
  "post-merge:",
] as const);

const FORBIDDEN_EXACT_SET = new Set<string>(FORBIDDEN_GOVERNANCE_LABELS);

/**
 * Determine whether a label name is reserved for governance/trusted state machines.
 */
export function isForbiddenGovernanceLabel(label: string): boolean {
  const lower = label.toLowerCase();
  return (
    FORBIDDEN_EXACT_SET.has(lower) ||
    FORBIDDEN_GOVERNANCE_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

/**
 * Filter proposed triage labels through governance bans, allowlist, and existing repo labels.
 */
export function filterAllowedTriageLabels(
  proposedLabels: readonly unknown[],
  {
    allowedLabels,
    existingRepoLabels,
    needsHuman = false,
  }: {
    readonly allowedLabels: readonly string[];
    readonly existingRepoLabels: readonly string[];
    readonly needsHuman?: boolean;
  },
): readonly string[] {
  const allowSet = new Set(allowedLabels.map((s) => s.trim()).filter(Boolean));
  if (allowSet.size === 0) return Object.freeze([]);
  const existingSet = new Set(existingRepoLabels);
  const accepted: string[] = [];
  for (const candidate of proposedLabels) {
    if (typeof candidate !== "string") continue;
    if (isForbiddenGovernanceLabel(candidate)) continue;
    if (!allowSet.has(candidate) || !existingSet.has(candidate)) continue;
    if (!accepted.includes(candidate)) accepted.push(candidate);
  }
  if (
    needsHuman &&
    allowSet.has("needs-human") &&
    existingSet.has("needs-human") &&
    !isForbiddenGovernanceLabel("needs-human") &&
    !accepted.includes("needs-human")
  ) {
    accepted.push("needs-human");
  }
  return Object.freeze(accepted);
}

export interface IntakeAdmissionParams {
  readonly title?: string;
  readonly body?: string;
  readonly issueType?: "Bug" | "Feature" | "Task";
  readonly labels: readonly string[];
  readonly needsHuman: boolean;
  readonly isHumanAuthor?: boolean;
  readonly isMainRed?: boolean;
  readonly isChangelog?: boolean;
  readonly conwipEnabled?: boolean;
  readonly readyQueueCount?: number;
  readonly conwipHighWater?: number;
  readonly bypassLabels?: readonly string[];
  readonly scopeEntries?: readonly ScopeExclusionEntry[];
}

export interface IntakeAdmissionDecision {
  readonly admitted: boolean;
  readonly bypassedBackpressure: boolean;
  readonly reason: string;
}

/**
 * Evaluate whether a triaged issue can enter the ready queue under Q2 fail-closed rules,
 * CONWIP backpressure, and scope memory.
 */
export function evaluateIntakeAdmission({
  title = "",
  body = "",
  issueType,
  labels,
  needsHuman,
  isHumanAuthor = false,
  isMainRed = false,
  isChangelog = false,
  conwipEnabled = false,
  readyQueueCount = 0,
  conwipHighWater = 25,
  bypassLabels = ["main-red", "upstream-changelog", "changelog"],
  scopeEntries = [],
}: IntakeAdmissionParams): IntakeAdmissionDecision {
  if (issueType === "Feature") {
    return Object.freeze({
      admitted: false,
      bypassedBackpressure: false,
      reason: "feature-requires-human-approval",
    });
  }

  if (needsHuman) {
    return Object.freeze({
      admitted: false,
      bypassedBackpressure: false,
      reason: "escalated-to-human",
    });
  }

  const scopeCheck = matchOutOfScopeProposal(
    { title, message: body },
    scopeEntries,
  );
  if (scopeCheck.excluded) {
    return Object.freeze({
      admitted: false,
      bypassedBackpressure: false,
      reason: scopeCheck.reason ?? "matched-out-of-scope-kb",
    });
  }

  const bypass = isConwipBypassEligible(
    {
      labels,
      isHumanAuthored: isHumanAuthor,
      isMainRed,
      isChangelog,
    },
    bypassLabels,
  );

  if (bypass) {
    return Object.freeze({
      admitted: true,
      bypassedBackpressure: true,
      reason: "bypass-priority-item",
    });
  }

  if (conwipEnabled && readyQueueCount >= conwipHighWater) {
    return Object.freeze({
      admitted: false,
      bypassedBackpressure: false,
      reason: `conwip-high-water-reached (${readyQueueCount}/${conwipHighWater})`,
    });
  }

  return Object.freeze({
    admitted: true,
    bypassedBackpressure: false,
    reason: "admitted",
  });
}
