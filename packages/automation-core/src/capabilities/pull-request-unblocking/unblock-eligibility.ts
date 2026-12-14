import type { PrSnapshotIR } from "#shared/kernel/index.ts";
import { hasHumanHoldLabel } from "#shared/work-tracking/index.ts";

export type UnblockTargetMode =
  | "fix-checks"
  | "resolve-threads"
  | "rebase"
  | "none";

export interface UnblockEligibilityInput {
  readonly snapshot: PrSnapshotIR;
  readonly labels: readonly string[];
  readonly authorLogin: string;
  readonly isBotAuthor?: boolean;
  readonly attemptCount: number;
  readonly maxAttempts?: number;
  readonly trustedBots?: readonly string[];
  readonly holdLabels?: readonly string[];
}

export interface UnblockEligibilityDecision {
  readonly eligible: boolean;
  readonly targetMode: UnblockTargetMode;
  readonly reason: string;
}

const DEFAULT_MAX_UNBLOCK_ATTEMPTS = 3;

/**
 * Deterministically evaluate whether an open PR is eligible for automated unblocking
 * (`fix-checks`, `resolve-threads`, or `rebase`) while respecting human holds and attempt caps.
 */
export function evaluateUnblockEligibility(
  input: UnblockEligibilityInput,
): UnblockEligibilityDecision {
  const maxAttempts = Math.max(
    1,
    Math.trunc(input.maxAttempts ?? DEFAULT_MAX_UNBLOCK_ATTEMPTS),
  );
  if (input.snapshot.state !== "OPEN") {
    return { eligible: false, targetMode: "none", reason: "PR is not open" };
  }
  if (input.snapshot.isDraft) {
    return { eligible: false, targetMode: "none", reason: "PR is draft" };
  }
  if (hasHumanHoldLabel(input.labels, input.holdLabels)) {
    return {
      eligible: false,
      targetMode: "none",
      reason: "PR carries human-hold label",
    };
  }
  if (input.snapshot.ownerGatePending) {
    return {
      eligible: false,
      targetMode: "none",
      reason: "Owner gate approval pending",
    };
  }
  if (input.attemptCount >= maxAttempts) {
    return {
      eligible: false,
      targetMode: "none",
      reason: `Unblock attempt cap (${maxAttempts}) reached`,
    };
  }

  const hasFailingCheck = input.snapshot.checks.some(
    (check) => check.state === "FAILURE",
  );
  if (hasFailingCheck) {
    return {
      eligible: true,
      targetMode: "fix-checks",
      reason: "Failing check run detected on PR",
    };
  }
  if (input.snapshot.mergeable === "CONFLICTING") {
    return {
      eligible: true,
      targetMode: "rebase",
      reason: "PR has merge conflicts requiring branch sync",
    };
  }
  if (input.snapshot.unresolvedThreads.length > 0) {
    return {
      eligible: true,
      targetMode: "resolve-threads",
      reason: "Unresolved review threads require remediation",
    };
  }
  return {
    eligible: false,
    targetMode: "none",
    reason: "No blocking checks, conflicts, or unresolved threads remain",
  };
}
