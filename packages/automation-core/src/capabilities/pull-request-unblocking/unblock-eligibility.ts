import {
  DEPENDABOT_USER_LOGIN,
  type PrSnapshotIR,
} from "#shared/kernel/index.ts";
import { hasHumanHoldLabel } from "#shared/work-tracking/index.ts";

export type UnblockTargetMode =
  "fix-checks" | "resolve-threads" | "rebase" | "none";

export interface AttemptKeyInput {
  readonly headSha: string;
  readonly failedHeadSha?: string | undefined;
  readonly triggerEvent?: string | undefined;
}

export interface UnblockEligibilityInput {
  readonly snapshot: PrSnapshotIR;
  readonly labels: readonly string[];
  readonly authorLogin: string;
  readonly isBotAuthor?: boolean;
  readonly attemptCount: number;
  readonly maxAttempts?: number;
  readonly trustedBots?: readonly string[];
  readonly holdLabels?: readonly string[];
  readonly mergeStateStatus?: string | undefined;
  readonly syncStaleBase?: boolean | undefined;
  readonly isInMergeQueue?: boolean | undefined;
}

export interface UnblockEligibilityDecision {
  readonly eligible: boolean;
  readonly targetMode: UnblockTargetMode;
  readonly reason: string;
}

const DEFAULT_MAX_UNBLOCK_ATTEMPTS = 3;
const SAFE_ATTEMPT_KEY_CHARS_RE = /[^a-z0-9._-]/gu;

function isDependabotAuthor(
  authorLogin: string,
  isBotAuthor?: boolean,
): boolean {
  const normalized = authorLogin.trim().toLowerCase();
  return (
    normalized === DEPENDABOT_USER_LOGIN ||
    (Boolean(isBotAuthor) && normalized === "dependabot")
  );
}

function normalizeAttemptKeySegment(value: string | undefined): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replaceAll(SAFE_ATTEMPT_KEY_CHARS_RE, "_");
}

/**
 * Compute the deduplication key recorded in unblock round markers.
 * Non-`merge_group` attempts on `headSha` return `headSha` unchanged, while
 * `merge_group` failures scope the key by `failedHeadSha` so a prior non-push
 * unblock on `headSha` does not mask a later merge-queue failure while repeat
 * attempts on the same failure stay deduplicated.
 */
export function computeAttemptKey(input: AttemptKeyInput): string {
  const head = normalizeAttemptKeySegment(input.headSha);
  if (head === "") {
    return "";
  }
  const failed = normalizeAttemptKeySegment(input.failedHeadSha);
  const trigger = normalizeAttemptKeySegment(input.triggerEvent);
  if (trigger === "merge_group") {
    return failed !== "" && failed !== head
      ? `${head}:merge_group:${failed}`
      : `${head}:merge_group`;
  }
  if (failed !== "" && failed !== head) {
    const scope = trigger !== "" ? trigger : "failed";
    return `${head}:${scope}:${failed}`;
  }
  return head;
}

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
  if (input.isInMergeQueue || input.snapshot.isInMergeQueue) {
    return {
      eligible: false,
      targetMode: "none",
      reason: "PR is already in the merge queue",
    };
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
  if (isDependabotAuthor(input.authorLogin, input.isBotAuthor)) {
    return {
      eligible: false,
      targetMode: "none",
      reason:
        "Dependabot pull requests are not auto-unblocked to preserve Dependabot commit provenance",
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
  if (
    input.syncStaleBase &&
    (input.mergeStateStatus ?? "").trim().toUpperCase() === "BEHIND"
  ) {
    return {
      eligible: true,
      targetMode: "rebase",
      reason: "PR branch is behind base branch and stale-base sync is enabled",
    };
  }
  return {
    eligible: false,
    targetMode: "none",
    reason: "No blocking checks, conflicts, or unresolved threads remain",
  };
}
