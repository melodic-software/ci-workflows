/**
 * Pure intake triage policy:
 * - Governance-label boundary (`filterAllowedTriageLabels` strips protected labels).
 * - CONWIP & `.out-of-scope/` admission check (human issues, `main`-red bugs, and
 *   changelogs always bypass backpressure).
 */

import {
  isConwipBypassEligible,
  matchOutOfScopeProposal,
} from "../sweep/index.mjs";

/** @typedef {import("../../shared/policy-types.js").ScopeExclusionEntry} ScopeExclusionEntry */

export const FORBIDDEN_GOVERNANCE_LABELS = Object.freeze([
  "agent-ready",
  "provenance: untrusted",
  "governance-managed",
]);

export const FORBIDDEN_GOVERNANCE_PREFIXES = Object.freeze([
  "work-class:",
  "status:",
  "merge-path:",
  "post-merge:",
]);

const FORBIDDEN_EXACT_SET = new Set(FORBIDDEN_GOVERNANCE_LABELS);

/**
 * Determine whether a label name is reserved for governance/trusted state machines.
 * @param {string} label
 * @returns {boolean}
 */
export function isForbiddenGovernanceLabel(label) {
  const lower = label.toLowerCase();
  return (
    FORBIDDEN_EXACT_SET.has(lower) ||
    FORBIDDEN_GOVERNANCE_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

/**
 * Filter proposed triage labels through governance bans, allowlist, and existing repo labels.
 * @param {readonly unknown[]} proposedLabels
 * @param {{
 *   readonly allowedLabels: readonly string[];
 *   readonly existingRepoLabels: readonly string[];
 * }} options
 * @returns {readonly string[]}
 */
export function filterAllowedTriageLabels(
  proposedLabels,
  { allowedLabels, existingRepoLabels },
) {
  const allowSet = new Set(allowedLabels.map((s) => s.trim()).filter(Boolean));
  if (allowSet.size === 0) return Object.freeze([]);
  const existingSet = new Set(existingRepoLabels);
  /** @type {string[]} */
  const accepted = [];
  for (const candidate of proposedLabels) {
    if (typeof candidate !== "string") continue;
    if (isForbiddenGovernanceLabel(candidate)) continue;
    if (!allowSet.has(candidate) || !existingSet.has(candidate)) continue;
    if (!accepted.includes(candidate)) accepted.push(candidate);
  }
  return Object.freeze(accepted);
}

/**
 * Evaluate whether a triaged issue can enter the ready queue under Q2 fail-closed rules,
 * CONWIP backpressure, and scope memory.
 * @param {{
 *   readonly title?: string;
 *   readonly body?: string;
 *   readonly issueType?: "Bug" | "Feature" | "Task";
 *   readonly labels: readonly string[];
 *   readonly needsHuman: boolean;
 *   readonly isHumanAuthor?: boolean;
 *   readonly isMainRed?: boolean;
 *   readonly isChangelog?: boolean;
 *   readonly conwipEnabled?: boolean;
 *   readonly readyQueueCount?: number;
 *   readonly conwipHighWater?: number;
 *   readonly bypassLabels?: readonly string[];
 *   readonly scopeEntries?: readonly ScopeExclusionEntry[];
 * }} params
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
}) {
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
