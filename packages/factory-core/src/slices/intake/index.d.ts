import type { ScopeExclusionEntry } from "../../shared/policy-types.js";

export declare const FORBIDDEN_GOVERNANCE_LABELS: readonly string[];
export declare const FORBIDDEN_GOVERNANCE_PREFIXES: readonly string[];
export declare function isForbiddenGovernanceLabel(label: string): boolean;
export declare function filterAllowedTriageLabels(
  proposedLabels: readonly unknown[],
  options: {
    readonly allowedLabels: readonly string[];
    readonly existingRepoLabels: readonly string[];
  },
): readonly string[];
export declare function evaluateIntakeAdmission(params: {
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
}): {
  readonly admitted: boolean;
  readonly bypassedBackpressure: boolean;
  readonly reason: string;
};
