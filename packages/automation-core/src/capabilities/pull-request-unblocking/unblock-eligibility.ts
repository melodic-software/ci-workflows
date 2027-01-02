import {
  DEPENDABOT_USER_LOGIN,
  isStandardsSyncPullRequest,
  normalizeBotBaseLogin,
} from "#shared/code-hosting/index.ts";
import { DEFAULT_REVIEW_POLICY, REVIEW_POLICY_RANGES } from "#shared/configuration/index.ts";
import type { PrSnapshotIR } from "#shared/kernel/index.ts";
import {
  findBlockingPrLabel,
  hasHumanHoldLabel,
  PR_STOP_REASONS,
} from "#shared/work-tracking/index.ts";

import type { MaintainerOrder } from "./maintainer-order.ts";

export type UnblockTargetMode =
  "fix-checks" | MaintainerOrder["mode"] | "resolve-threads" | "rebase" | "none";

export type BaseBranchHealth = "green" | "red" | "unknown";

export const MAX_ACTIVE_AUTHOR_COOLDOWN_MINUTES = REVIEW_POLICY_RANGES.authorCooldownMinutes.max;
export const ACTIVE_SESSION_COOLDOWN_REASON = "active-session-cooldown";
const MILLIS_PER_MINUTE = 60_000;

export const DEFAULT_KNOWN_BOT_LOGINS: readonly string[] = Object.freeze([
  "github-actions",
  "melodic-automation-lanes",
  "dependabot",
  "renovate",
]);

export interface AttemptKeyInput {
  readonly headSha: string;
  readonly failedHeadSha?: string | undefined;
  readonly triggerEvent?: string | undefined;
  readonly order?: MaintainerOrder | undefined;
}

export interface ActiveAuthorCooldownInput {
  readonly headCommitTimestamp?: string | undefined;
  readonly headCommitAuthorLogin?: string | undefined;
  readonly headCommitAuthorIsBot?: boolean | undefined;
  readonly activeAuthorCooldownMinutes?: number | undefined;
  readonly nowIso?: string | undefined;
  readonly knownBotLogins?: readonly string[] | undefined;
}

export interface ActiveAuthorCooldownDecision {
  readonly active: boolean;
  readonly cooldownMinutes: number;
  readonly elapsedMinutes?: number | undefined;
  readonly remainingMinutes?: number | undefined;
  readonly reasonCode?: typeof ACTIVE_SESSION_COOLDOWN_REASON | undefined;
  readonly detail: string;
}

export interface UnblockEligibilityInput {
  readonly snapshot: PrSnapshotIR;
  readonly labels: readonly string[];
  readonly authorLogin: string;
  readonly headRef?: string | undefined;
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
  readonly headCommitTimestamp?: string | undefined;
  readonly headCommitAuthorLogin?: string | undefined;
  readonly headCommitAuthorIsBot?: boolean | undefined;
  readonly activeAuthorCooldownMinutes?: number | undefined;
  readonly triggerEvent?: string | undefined;
  readonly order?: MaintainerOrder | undefined;
  readonly nowIso?: string | undefined;
}

export interface UnblockEligibilityDecision {
  readonly eligible: boolean;
  readonly targetMode: UnblockTargetMode;
  readonly reason: string;
  readonly deterministicOnly?: boolean | undefined;
  readonly cooldown?: ActiveAuthorCooldownDecision | undefined;
}

const SAFE_ATTEMPT_KEY_CHARS_RE = /[^a-z0-9._-]/gu;
const BOT_SUFFIX_RE = /\[bot\]$/iu;

function isDependabotAuthor(authorLogin: string, isBotAuthor?: boolean): boolean {
  const normalized = authorLogin.trim().toLowerCase();
  return (
    normalized === DEPENDABOT_USER_LOGIN || (Boolean(isBotAuthor) && normalized === "dependabot")
  );
}

function isBotCommitAuthor(params: {
  readonly authorLogin?: string | undefined;
  readonly isBot?: boolean | undefined;
  readonly knownBotLogins: ReadonlySet<string>;
}): boolean {
  if (params.isBot) return true;
  const raw = (params.authorLogin ?? "").trim();
  if (raw === "") return false;
  if (BOT_SUFFIX_RE.test(raw)) return true;
  const base = normalizeBotBaseLogin(raw);
  return base !== "" && params.knownBotLogins.has(base);
}

export function normalizeActiveAuthorCooldownMinutes(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_REVIEW_POLICY.authorCooldownMinutes;
  }
  const truncated = Math.trunc(raw);
  if (truncated <= 0) return 0;
  return Math.min(MAX_ACTIVE_AUTHOR_COOLDOWN_MINUTES, truncated);
}

export function evaluateActiveAuthorCooldown(
  input: ActiveAuthorCooldownInput,
): ActiveAuthorCooldownDecision {
  const cooldownMinutes = normalizeActiveAuthorCooldownMinutes(input.activeAuthorCooldownMinutes);
  if (cooldownMinutes === 0) {
    return Object.freeze({
      active: false,
      cooldownMinutes: 0,
      detail: "active-author cooldown disabled (authorCooldownMinutes=0)",
    });
  }

  const knownBots = new Set(
    (input.knownBotLogins ?? DEFAULT_KNOWN_BOT_LOGINS).map((login) => normalizeBotBaseLogin(login)),
  );
  if (
    isBotCommitAuthor({
      authorLogin: input.headCommitAuthorLogin,
      isBot: input.headCommitAuthorIsBot,
      knownBotLogins: knownBots,
    })
  ) {
    return Object.freeze({
      active: false,
      cooldownMinutes,
      detail: "latest head commit is authored by a bot; cooldown not applied",
    });
  }

  const rawTimestamp = (input.headCommitTimestamp ?? "").trim();
  if (rawTimestamp === "") {
    return Object.freeze({
      active: false,
      cooldownMinutes,
      detail: "head commit timestamp unavailable; cooldown not applied",
    });
  }

  const commitMs = Date.parse(rawTimestamp);
  const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
  if (!Number.isFinite(commitMs) || !Number.isFinite(nowMs)) {
    return Object.freeze({
      active: false,
      cooldownMinutes,
      detail: "invalid commit or clock timestamp; cooldown not applied",
    });
  }

  const elapsedMs = Math.max(0, nowMs - commitMs);
  const windowMs = cooldownMinutes * MILLIS_PER_MINUTE;
  const elapsedMinutes = Math.floor(elapsedMs / MILLIS_PER_MINUTE);
  if (elapsedMs < windowMs) {
    const remainingMinutes = Math.max(1, Math.ceil((windowMs - elapsedMs) / MILLIS_PER_MINUTE));
    return Object.freeze({
      active: true,
      cooldownMinutes,
      elapsedMinutes,
      remainingMinutes,
      reasonCode: ACTIVE_SESSION_COOLDOWN_REASON,
      detail: `latest non-bot commit was ${elapsedMinutes}m ago (< ${cooldownMinutes}m cooldown; ${remainingMinutes}m remaining)`,
    });
  }

  return Object.freeze({
    active: false,
    cooldownMinutes,
    elapsedMinutes,
    remainingMinutes: 0,
    detail: `latest non-bot commit was ${elapsedMinutes}m ago (>= ${cooldownMinutes}m cooldown)`,
  });
}

export function isStartedByHand(triggerEvent: string | undefined): boolean {
  return triggerEvent?.trim().toLowerCase() === "workflow_dispatch";
}

function normalizeAttemptKeySegment(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replaceAll(SAFE_ATTEMPT_KEY_CHARS_RE, "_");
}

export function computeAttemptKey(input: AttemptKeyInput): string {
  const head = normalizeAttemptKeySegment(input.headSha);
  if (head === "") {
    return "";
  }
  if (input.order !== undefined) {
    const [kind, id] =
      input.order.mode === "resolve-rejection"
        ? ["rejected", input.order.rejectedRunId]
        : ["review", input.order.review.id];
    return `${head}:${kind}:${normalizeAttemptKeySegment(id)}`;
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

function rejectUnblock(
  reason: string,
  extra?: Partial<Pick<UnblockEligibilityDecision, "cooldown">>,
): UnblockEligibilityDecision {
  return { eligible: false, targetMode: "none", reason, ...extra };
}

function checkPullRequestState(input: UnblockEligibilityInput): UnblockEligibilityDecision | null {
  if (input.snapshot.state !== "OPEN") {
    return rejectUnblock("PR is not open");
  }
  if (input.snapshot.isDraft) {
    return rejectUnblock("PR is draft");
  }
  if (input.isInMergeQueue || input.snapshot.isInMergeQueue) {
    return rejectUnblock("PR is already in the merge queue");
  }
  if (isStandardsSyncPullRequest(input)) {
    return rejectUnblock(
      "The files of a standards-sync PR may only change in melodic-software/standards; fix the cause there",
    );
  }
  return null;
}

function checkPreconditionBlockers(
  input: UnblockEligibilityInput,
): UnblockEligibilityDecision | null {
  const stateBlocker = checkPullRequestState(input);
  if (stateBlocker) {
    return stateBlocker;
  }
  const blocking = findBlockingPrLabel(input.labels, "unblock");
  if (blocking?.stopReason === PR_STOP_REASONS.SESSION_OWNED) {
    return rejectUnblock(
      `${blocking.stopReason}: a local session owns this PR; remove '${blocking.label}' to hand it to unblock`,
    );
  }
  if (blocking || hasHumanHoldLabel(input.labels, input.holdLabels)) {
    return rejectUnblock("PR carries human-hold label");
  }
  if (input.snapshot.ownerGatePending) {
    return rejectUnblock("Owner gate approval pending");
  }
  if (input.baseBranchHealth === "red" && !input.isBreakGlassPr) {
    return rejectUnblock(
      "Base branch is red; pausing non-break-glass PR unblock until main recovers",
    );
  }
  if (!isStartedByHand(input.triggerEvent) && input.order === undefined) {
    const cooldown = evaluateActiveAuthorCooldown({
      headCommitTimestamp: input.headCommitTimestamp,
      headCommitAuthorLogin: input.headCommitAuthorLogin,
      headCommitAuthorIsBot: input.headCommitAuthorIsBot,
      activeAuthorCooldownMinutes: input.activeAuthorCooldownMinutes,
      nowIso: input.nowIso,
      knownBotLogins: [...DEFAULT_KNOWN_BOT_LOGINS, ...(input.trustedBots ?? [])],
    });
    if (cooldown.active) {
      return rejectUnblock(ACTIVE_SESSION_COOLDOWN_REASON, { cooldown });
    }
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

export function evaluateUnblockEligibility(
  input: UnblockEligibilityInput,
): UnblockEligibilityDecision {
  const blocker = checkPreconditionBlockers(input);
  if (blocker) {
    return blocker;
  }

  const maxAttempts = Math.trunc(input.maxAttempts ?? DEFAULT_REVIEW_POLICY.maxRepairRounds);
  if (maxAttempts < 1) return rejectUnblock("Automatic repair is off: maxRepairRounds is 0");
  const hasFailingCheck = input.snapshot.checks.some((check) => check.state === "FAILURE");
  const mergeStateUpper = (input.mergeStateStatus ?? "").trim().toUpperCase();
  const isConflicting = input.snapshot.mergeable === "CONFLICTING" || mergeStateUpper === "DIRTY";
  const isStaleBehind = Boolean(input.syncStaleBase) && mergeStateUpper === "BEHIND";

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
  if (input.order !== undefined) {
    return {
      eligible: true,
      targetMode: input.order.mode,
      reason:
        input.order.mode === "resolve-rejection"
          ? "A maintainer rejected the merge with a comment"
          : "A maintainer submitted a review",
    };
  }
  if (hasFailingCheck) {
    return { eligible: true, targetMode: "fix-checks", reason: "Failing check run detected on PR" };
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
