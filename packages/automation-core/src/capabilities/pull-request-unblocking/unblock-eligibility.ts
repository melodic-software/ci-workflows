import { DEPENDABOT_USER_LOGIN, type PrSnapshotIR } from "#shared/kernel/index.ts";
import { hasHumanHoldLabel } from "#shared/work-tracking/index.ts";

export type UnblockTargetMode = "fix-checks" | "resolve-threads" | "rebase" | "none";

export type BaseBranchHealth = "green" | "red" | "unknown";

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
  readonly baseBranchHealth?: BaseBranchHealth | undefined;
  readonly isBreakGlassPr?: boolean | undefined;
  readonly allowDeterministicDependabotFix?: boolean | undefined;
}

export interface UnblockEligibilityDecision {
  readonly eligible: boolean;
  readonly targetMode: UnblockTargetMode;
  readonly reason: string;
  readonly deterministicOnly?: boolean | undefined;
}

const DEFAULT_MAX_UNBLOCK_ATTEMPTS = 3;
const SAFE_ATTEMPT_KEY_CHARS_RE = /[^a-z0-9._-]/gu;

function isDependabotAuthor(authorLogin: string, isBotAuthor?: boolean): boolean {
  const normalized = authorLogin.trim().toLowerCase();
  return (
    normalized === DEPENDABOT_USER_LOGIN || (Boolean(isBotAuthor) && normalized === "dependabot")
  );
}

function normalizeAttemptKeySegment(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replaceAll(SAFE_ATTEMPT_KEY_CHARS_RE, "_");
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
    const scope = trigger === "" ? "failed" : trigger;
    return `${head}:${scope}:${failed}`;
  }
  return head;
}

function rejectUnblock(reason: string): UnblockEligibilityDecision {
  return { eligible: false, targetMode: "none", reason };
}

function checkPreconditionBlockers(
  input: UnblockEligibilityInput,
): UnblockEligibilityDecision | null {
  if (input.snapshot.state !== "OPEN") {
    return rejectUnblock("PR is not open");
  }
  if (input.snapshot.isDraft) {
    return rejectUnblock("PR is draft");
  }
  if (input.isInMergeQueue || input.snapshot.isInMergeQueue) {
    return rejectUnblock("PR is already in the merge queue");
  }
  if (hasHumanHoldLabel(input.labels, input.holdLabels)) {
    return rejectUnblock("PR carries human-hold label");
  }
  if (input.baseBranchHealth === "red" && !input.isBreakGlassPr) {
    return rejectUnblock(
      "Base branch is red; pausing non-break-glass PR unblock until main recovers",
    );
  }
  return null;
}

function evaluateDependabotEligibility(params: {
  readonly input: UnblockEligibilityInput;
  readonly maxAttempts: number;
  readonly hasFailingCheck: boolean;
  readonly isConflicting: boolean;
  readonly isStaleBehind: boolean;
}): UnblockEligibilityDecision {
  const { input, maxAttempts, hasFailingCheck, isConflicting, isStaleBehind } = params;
  const canRunDeterministicOnly =
    Boolean(input.allowDeterministicDependabotFix) &&
    input.attemptCount < maxAttempts &&
    !isConflicting &&
    input.snapshot.unresolvedThreads.length === 0 &&
    (hasFailingCheck || isStaleBehind);

  if (canRunDeterministicOnly) {
    return {
      eligible: true,
      targetMode: hasFailingCheck ? "fix-checks" : "rebase",
      deterministicOnly: true,
      reason:
        "Dependabot pull request eligible for deterministic-only remediation (LLM branch push disabled)",
    };
  }
  return rejectUnblock(
    "Dependabot pull requests are not auto-unblocked to preserve Dependabot commit provenance",
  );
}

/**
 * Deterministically evaluate whether an open PR is eligible for automated unblocking
 * (`fix-checks`, `resolve-threads`, or `rebase`) while respecting human holds and attempt caps.
 */
export function evaluateUnblockEligibility(
  input: UnblockEligibilityInput,
): UnblockEligibilityDecision {
  const blocker = checkPreconditionBlockers(input);
  if (blocker) {
    return blocker;
  }

  const maxAttempts = Math.max(1, Math.trunc(input.maxAttempts ?? DEFAULT_MAX_UNBLOCK_ATTEMPTS));
  const hasFailingCheck = input.snapshot.checks.some((check) => check.state === "FAILURE");
  const mergeStateUpper = (input.mergeStateStatus ?? "").trim().toUpperCase();
  const isConflicting = input.snapshot.mergeable === "CONFLICTING" || mergeStateUpper === "DIRTY";
  const isStaleBehind = Boolean(input.syncStaleBase) && mergeStateUpper === "BEHIND";
  const hasRepairWork =
    hasFailingCheck || isConflicting || input.snapshot.unresolvedThreads.length > 0;

  if (input.snapshot.ownerGatePending && !hasRepairWork) {
    return rejectUnblock("Owner gate approval pending");
  }
  if (isDependabotAuthor(input.authorLogin, input.isBotAuthor)) {
    return evaluateDependabotEligibility({
      input,
      maxAttempts,
      hasFailingCheck,
      isConflicting,
      isStaleBehind,
    });
  }
  if (input.attemptCount >= maxAttempts) {
    return rejectUnblock(`Unblock attempt cap (${maxAttempts}) reached`);
  }
  if (hasFailingCheck) {
    return {
      eligible: true,
      targetMode: "fix-checks",
      reason: "Failing check run detected on PR",
    };
  }
  if (isConflicting) {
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
  if (isStaleBehind) {
    return {
      eligible: true,
      targetMode: "rebase",
      reason: "PR branch is behind base branch and stale-base sync is enabled",
    };
  }
  return rejectUnblock("No blocking checks, conflicts, or unresolved threads remain");
}
