import { writeFileSync } from "node:fs";

import {
  type BaseBranchHealth,
  buildUnblockPrompt,
  computeAttemptKey,
  evaluateStaleBaseSyncPlan,
  evaluateUnblockEligibility,
  findRejectionBlocker,
  formatUnblockRoundMarker,
  hasHumanHoldLabel,
  isReviewOnHold,
  isStartedByHand,
  type MergeableState,
  normalizeFailingChecks,
  type PrSnapshotIR,
  parseLatestUnblockMarker,
  renderStageStepSummary,
  resolveConflictAction,
  resolveStaleBaseSyncMode,
  type UnblockEligibilityDecision,
} from "#automation-core";
import { isApprovalDemand } from "#automation-core/code-hosting";
import { omitUndefined, type ReviewPolicy } from "#automation-core/types";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { nonBlankString, pickFields, readTrimmedString } from "./payload.ts";
import { resolveRepairPolicy } from "./review-policy.ts";
import { readPayload } from "./shared.ts";
import { buildExtraContext, buildUnblockChecks } from "./unblock-checks.ts";
import { handleRenderUnblockComment } from "./unblock-comment.ts";
import {
  extractTrustedUnblockCommentBodies,
  handleValidateResolvedThreads,
  normalizeReviewThreads,
  toStringArray,
} from "./unblock-validate.ts";

function toVerdictComments(raw: unknown) {
  return (Array.isArray(raw) ? raw : []).map((comment) => ({
    id: "",
    authorLogin: String(comment?.authorLogin ?? ""),
    body: String(comment?.body ?? ""),
    createdAt: "",
  }));
}

function toPrState(raw: unknown): PrSnapshotIR["state"] {
  const s = String(raw ?? "OPEN").toUpperCase();
  if (s === "CLOSED" || s === "MERGED") return s;
  return "OPEN";
}

function toMergeableState(raw: unknown, mergeStateStatus?: unknown): MergeableState {
  const s = String(raw ?? "UNKNOWN").toUpperCase();
  if (s === "MERGEABLE" || s === "CONFLICTING") return s;
  if (String(mergeStateStatus ?? "").toUpperCase() === "DIRTY") {
    return "CONFLICTING";
  }
  return "UNKNOWN";
}

type Payload = Readonly<Record<string, unknown>>;

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readMergeStateStatus(payload: Payload): string {
  return String(payload.mergeStateStatus ?? "").trim();
}

function isFromFork(payload: Payload): boolean {
  return Boolean(payload.isCrossRepository || payload.isFork);
}

function readTrigger(payload: Payload) {
  const read = (name: string) => String(payload[name] ?? "").trim();
  return {
    failedHeadSha: read("failedHeadSha"),
    failedRunId: read("failedRunId"),
    triggerEvent: read("triggerEvent"),
    mergeGroupBaseSha: read("mergeGroupBaseSha"),
  };
}

function readRounds(payload: Payload, policy: ReviewPolicy) {
  const { pushedUnblockRounds = 0 } = pickFields(payload, "number", ["pushedUnblockRounds"]);
  const lastMarker = parseLatestUnblockMarker(extractTrustedUnblockCommentBodies(payload.comments));
  return {
    maxRounds: policy.maxRepairRounds,
    priorRounds: Math.max(pushedUnblockRounds, lastMarker.attempt ?? 0),
    lastMarker,
  };
}

function readHeadCommit(payload: Payload) {
  return omitUndefined({
    headCommitTimestamp: readTrimmedString(payload.headCommitTimestamp) || undefined,
    headCommitAuthorLogin: readTrimmedString(payload.headCommitAuthorLogin) || undefined,
    ...pickFields(payload, "boolean", ["headCommitAuthorIsBot"]),
    nowIso: readTrimmedString(payload.nowIso) || undefined,
  });
}

function readBaseBranchHealth(raw: unknown): BaseBranchHealth {
  const health = String(raw ?? "")
    .trim()
    .toLowerCase();
  return health === "green" || health === "red" ? health : "unknown";
}

function readSnapshot(
  payload: Payload,
  headSha: string,
  checks: PrSnapshotIR["checks"],
  rawThreads: unknown,
): PrSnapshotIR {
  const threads = normalizeReviewThreads(rawThreads);
  return {
    number: Number(payload.prNumber ?? 0),
    headSha,
    baseRef: String(payload.baseRef ?? "main"),
    state: toPrState(payload.prState),
    isDraft: Boolean(payload.isDraft),
    mergeable: toMergeableState(payload.mergeable, readMergeStateStatus(payload)),
    reviewDecision: null,
    checks,
    unresolvedThreads: threads.filter((t) => !t.resolved),
    hadPreviousPassingCi: Boolean(payload.hadPreviousPassingCi),
    ownerGatePending: Boolean(payload.ownerGatePending),
    isInMergeQueue: Boolean(payload.isInMergeQueue),
  };
}

interface UnblockCase {
  readonly payload: Payload;
  readonly headSha: string;
  readonly reviewOnHold: boolean;
  readonly waitsForPerson: boolean;
  readonly rejectionComment: string | undefined;
  readonly snapshot: PrSnapshotIR;
  readonly trigger: ReturnType<typeof readTrigger>;
  readonly rounds: ReturnType<typeof readRounds>;
  readonly policy: ReviewPolicy;
  readonly attemptKey: string;
  readonly staleBaseSyncMode: ReturnType<typeof resolveStaleBaseSyncMode>;
  readonly conflictAction: ReturnType<typeof resolveConflictAction>;
}

interface UnblockVerdict extends UnblockEligibilityDecision {
  readonly status: string;
  readonly shouldEscalate: boolean;
}

function findSkip(unblock: UnblockCase): { status: string; reason: string } | undefined {
  const { payload, headSha, attemptKey, rounds, reviewOnHold, snapshot, trigger } = unblock;
  const comment = unblock.rejectionComment;
  if (!payload.unblockEnabled) {
    return { status: "skipped", reason: "pull-request-unblocking is disabled" };
  }
  if (isFromFork(payload)) {
    return {
      status: "skipped-fork",
      reason: "Cross-repository fork pull requests are not auto-unblocked",
    };
  }
  const rejectionBlocker =
    comment !== undefined &&
    findRejectionBlocker({ comment, rejectedSha: trigger.failedHeadSha, headSha });
  if (rejectionBlocker) return { status: "skipped", reason: rejectionBlocker };
  const { found, sha } = rounds.lastMarker;
  const isRepeat = found && sha?.toLowerCase() === attemptKey.toLowerCase();
  if (isRepeat && !isStartedByHand(trigger.triggerEvent)) {
    return {
      status: "already-attempted-head",
      reason:
        attemptKey === headSha.trim().toLowerCase()
          ? `Unblock already attempted on HEAD ${headSha.slice(0, 7)}`
          : `Unblock already attempted for ${attemptKey}`,
    };
  }
  const isStartedByPerson = isStartedByHand(trigger.triggerEvent) || comment !== undefined;
  if (unblock.waitsForPerson && !isStartedByPerson) {
    return {
      status: "skipped",
      reason: "A person must approve this PR; only a person starts a repair of it",
    };
  }
  if (reviewOnHold && comment === undefined && snapshot.checks.length === 0) {
    return {
      status: "skipped",
      reason: `Pull request review is on hold or down for HEAD ${headSha.slice(0, 7)}`,
    };
  }
  return undefined;
}

function evaluateEligibility(unblock: UnblockCase): UnblockEligibilityDecision {
  const { payload, rounds, snapshot, staleBaseSyncMode, trigger } = unblock;
  const { authorIsBot: isBotAuthor, allowDeterministicDependabotFix = true } = pickFields(
    payload,
    "boolean",
    ["authorIsBot", "allowDeterministicDependabotFix"],
  );
  return evaluateUnblockEligibility({
    snapshot,
    labels: toStringArray(payload.labels),
    authorLogin: String(payload.authorLogin ?? ""),
    headRef: String(payload.headRef ?? ""),
    ...omitUndefined({ isBotAuthor }),
    attemptCount: rounds.priorRounds,
    maxAttempts: rounds.maxRounds,
    trustedBots: toStringArray(payload.configuredReviewerBots),
    mergeStateStatus: readMergeStateStatus(payload) || undefined,
    syncStaleBase: staleBaseSyncMode === "merge",
    isInMergeQueue: Boolean(payload.isInMergeQueue),
    baseBranchHealth: readBaseBranchHealth(payload.baseBranchHealth),
    isBreakGlassPr: Boolean(payload.isBreakGlassPr),
    allowDeterministicDependabotFix,
    ...readHeadCommit(payload),
    activeAuthorCooldownMinutes: unblock.policy.authorCooldownMinutes,
    triggerEvent: trigger.triggerEvent || undefined,
    isMergeRejected: unblock.rejectionComment !== undefined,
  });
}

function decideUnblock(unblock: UnblockCase): UnblockVerdict {
  const skip = findSkip(unblock);
  if (skip !== undefined) {
    return { ...skip, eligible: false, targetMode: "none", shouldEscalate: false };
  }
  const { priorRounds, maxRounds } = unblock.rounds;
  const decision = evaluateEligibility(unblock);
  if (decision.eligible) return { ...decision, status: "eligible", shouldEscalate: false };
  const shouldEscalate =
    !hasHumanHoldLabel(toStringArray(unblock.payload.labels)) &&
    priorRounds >= maxRounds &&
    decision.reason.startsWith("Unblock attempt cap");
  return {
    ...decision,
    status: shouldEscalate ? "escalate-max-rounds" : "skipped",
    shouldEscalate,
  };
}

function planStaleBaseSync(unblock: UnblockCase) {
  const { payload, snapshot, trigger, staleBaseSyncMode, conflictAction } = unblock;
  if (unblock.rejectionComment !== undefined) {
    return { shouldMerge: false, reason: "the comment of the rejection comes before a base merge" };
  }
  return evaluateStaleBaseSyncPlan({
    syncMode: staleBaseSyncMode,
    conflictAction,
    headRef: String(payload.headRef ?? ""),
    baseRef: snapshot.baseRef,
    mergeGroupBaseSha: trigger.mergeGroupBaseSha,
    isCrossRepository: isFromFork(payload),
    isInMergeQueue: Boolean(payload.isInMergeQueue),
    prNumber: snapshot.number,
    hasAgentWork:
      snapshot.checks.some((check) => check.state === "FAILURE") ||
      snapshot.mergeable === "CONFLICTING" ||
      snapshot.unresolvedThreads.length > 0,
  });
}

function describeThread(thread: unknown): string {
  if (!thread || typeof thread !== "object") return String(thread ?? "");
  const rec = thread as Record<string, unknown>;
  return `${String(rec.path ?? "unknown")}: ${String(rec.body ?? "")}`;
}

function renderUnblockPrompt(
  unblock: UnblockCase,
  targetMode: UnblockEligibilityDecision["targetMode"],
  failingChecks: ReturnType<typeof normalizeFailingChecks>,
  rawThreads: unknown,
): string {
  const threadNotes = Array.isArray(rawThreads) ? rawThreads.map(describeThread) : [];
  const extraContext = buildExtraContext({
    ...unblock.trigger,
    hasMergeGroupChecks: failingChecks.some((check) => check.source === "merge_group"),
    hasUnreadThreads: unblock.payload.reviewThreadsTruncated === true,
  });
  return buildUnblockPrompt({
    snapshot: unblock.snapshot,
    targetMode,
    failingChecks,
    ...(threadNotes.length > 0 ? { unresolvedThreadNotes: threadNotes } : {}),
    extraContext,
    ...omitUndefined({ rejectionComment: unblock.rejectionComment }),
  }).promptText;
}

function handleEvaluateUnblock(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const headSha = String(payload.headSha ?? "");
  const reviewOnHold = isReviewOnHold(toVerdictComments(payload.comments), headSha);
  const { checks, rawLogsByCheckName } = buildUnblockChecks(payload.failingChecks, reviewOnHold);
  const failingChecks = normalizeFailingChecks(checks, rawLogsByCheckName);
  const rejectionComment = readString(payload.rejectionComment);
  const isHeld = reviewOnHold && rejectionComment === undefined;
  const work: Payload = isHeld
    ? { ...payload, comments: [], reviewFindings: [], unresolvedThreads: [] }
    : payload;
  const payloadFile = nonBlankString(ctx.payloadFile);
  if (payloadFile !== undefined && Array.isArray(payload.failingChecks)) {
    writeFileSync(payloadFile, JSON.stringify({ ...work, failingChecks }), "utf8");
  }

  const trigger = readTrigger(payload);
  const { triggerEvent, failedHeadSha } = trigger;
  const rejectedRunId = readString(payload.rejectedRunId);
  const attemptKey = computeAttemptKey({ headSha, failedHeadSha, triggerEvent, rejectedRunId });
  const { policy, differences } = resolveRepairPolicy(ctx, payload);
  const rounds = readRounds(payload, policy);
  const { priorRounds, maxRounds } = rounds;
  const snapshot = readSnapshot(payload, headSha, checks, work.unresolvedThreads);
  const staleBaseSyncMode = resolveStaleBaseSyncMode(
    readString(payload.staleBaseSync),
    triggerEvent,
  );
  const unblock: UnblockCase = {
    payload,
    headSha,
    reviewOnHold,
    waitsForPerson: toVerdictComments(payload.comments).some(({ body }) => isApprovalDemand(body)),
    rejectionComment,
    snapshot,
    trigger,
    rounds,
    policy,
    attemptKey,
    staleBaseSyncMode,
    conflictAction: resolveConflictAction(readString(payload.conflictAction)),
  };
  const verdict = decideUnblock(unblock);
  const { eligible, targetMode, status, reason, shouldEscalate, cooldown } = verdict;
  const deterministicOnly = Boolean(verdict.deterministicOnly);

  const nextRound = eligible ? priorRounds + 1 : priorRounds;
  const marker = attemptKey ? formatUnblockRoundMarker(attemptKey, nextRound) : "";
  const staleBasePlan = eligible
    ? planStaleBaseSync(unblock)
    : { shouldMerge: false as const, reason: "PR is not eligible for unblock" };
  const unblockPrompt = eligible
    ? renderUnblockPrompt(unblock, targetMode, failingChecks, work.unresolvedThreads)
    : "";

  return {
    outputs: {
      "result-json": JSON.stringify({
        status,
        eligible,
        shouldEscalate,
        nextRound,
        maxRounds,
        priorRounds,
        targetMode,
        deterministicOnly,
        baseBranchHealth: readBaseBranchHealth(payload.baseBranchHealth),
        reason,
        cooldown,
        attemptKey,
        marker,
        staleBasePlan,
        prompt: unblockPrompt,
      }),
      "unblock-status": status,
      "unblock-eligible": String(eligible),
      "unblock-deterministic-only": String(deterministicOnly),
      "unblock-should-escalate": String(shouldEscalate),
      "unblock-round": String(nextRound),
      "unblock-max-rounds": String(maxRounds),
      "unblock-reason": reason,
      "unblock-target-mode": targetMode,
      "unblock-attempt-key": attemptKey,
      "unblock-marker": marker,
      "unblock-prompt": unblockPrompt,
      "stale-base-should-merge": String(staleBasePlan.shouldMerge),
      "stale-base-plan-json": staleBasePlan.shouldMerge ? JSON.stringify(staleBasePlan) : "",
    },
    summaryMarkdown: [
      eligible
        ? ""
        : renderStageStepSummary({
            stageId: "pull-request-unblocking",
            status: shouldEscalate ? "hold" : "skip",
            summary: `${status}: ${reason}`,
            detailsBody: `rounds=${priorRounds}/${maxRounds}`,
          }),
      differences,
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}

export const UNBLOCK_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["evaluate-unblock", handleEvaluateUnblock],
  ["render-unblock-comment", handleRenderUnblockComment],
  ["validate-resolved-threads", handleValidateResolvedThreads],
];
