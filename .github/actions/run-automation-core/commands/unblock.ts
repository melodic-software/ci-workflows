import { writeFileSync } from "node:fs";

import {
  type BaseBranchHealth,
  buildUnblockPrompt,
  computeAttemptKey,
  evaluateStaleBaseSyncPlan,
  evaluateUnblockEligibility,
  formatUnblockRoundMarker,
  hasHumanHoldLabel,
  isReviewOnHold,
  type MergeableState,
  normalizeFailingChecks,
  type PrSnapshotIR,
  parseLatestUnblockMarker,
  renderStageStepSummary,
  renderUnblockStickyComment,
  resolveConflictAction,
  resolveStaleBaseSyncMode,
  type UnblockEligibilityDecision,
} from "#automation-core";
import { omitUndefined } from "#automation-core/types";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { nonBlankString, nonEmptyString, pickFields, readTrimmedString } from "./payload.ts";
import { readPayload, writeRequestedOutputFile } from "./shared.ts";
import { buildMergeGroupExtraContext, buildUnblockChecks } from "./unblock-checks.ts";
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

function readRounds(payload: Payload) {
  const { maxRounds = 0, pushedUnblockRounds = 0 } = pickFields(payload, "number", [
    "maxRounds",
    "pushedUnblockRounds",
  ]);
  const lastMarker = parseLatestUnblockMarker(extractTrustedUnblockCommentBodies(payload.comments));
  return {
    maxRounds: maxRounds >= 1 ? Math.trunc(maxRounds) : 3,
    priorRounds: Math.max(pushedUnblockRounds, lastMarker.attempt ?? 0),
    lastMarker,
  };
}

function readCooldownMinutes(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
  const text = readTrimmedString(raw);
  return /^\d+$/u.test(text) ? Number.parseInt(text, 10) : undefined;
}

function readHeadCommit(payload: Payload) {
  return omitUndefined({
    headCommitTimestamp: readTrimmedString(payload.headCommitTimestamp) || undefined,
    headCommitAuthorLogin: readTrimmedString(payload.headCommitAuthorLogin) || undefined,
    ...pickFields(payload, "boolean", ["headCommitAuthorIsBot"]),
    activeAuthorCooldownMinutes: readCooldownMinutes(payload.activeAuthorCooldownMinutes),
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
  readonly snapshot: PrSnapshotIR;
  readonly trigger: ReturnType<typeof readTrigger>;
  readonly rounds: ReturnType<typeof readRounds>;
  readonly attemptKey: string;
  readonly staleBaseSyncMode: ReturnType<typeof resolveStaleBaseSyncMode>;
  readonly conflictAction: ReturnType<typeof resolveConflictAction>;
}

interface UnblockVerdict extends UnblockEligibilityDecision {
  readonly status: string;
  readonly shouldEscalate: boolean;
}

function findSkip(unblock: UnblockCase): { status: string; reason: string } | undefined {
  const { payload, headSha, attemptKey, rounds, reviewOnHold, snapshot } = unblock;
  if (!payload.unblockEnabled) {
    return { status: "skipped", reason: "pull-request-unblocking is disabled" };
  }
  if (isFromFork(payload)) {
    return {
      status: "skipped-fork",
      reason: "Cross-repository fork pull requests are not auto-unblocked",
    };
  }
  const { found, sha } = rounds.lastMarker;
  if (found && sha && sha.toLowerCase() === attemptKey.toLowerCase()) {
    return {
      status: "already-attempted-head",
      reason:
        attemptKey === headSha.trim().toLowerCase()
          ? `Unblock already attempted on HEAD ${headSha.slice(0, 7)}`
          : `Unblock already attempted for ${attemptKey}`,
    };
  }
  if (reviewOnHold && snapshot.checks.length === 0) {
    return {
      status: "skipped",
      reason: `Pull request review is on hold for HEAD ${headSha.slice(0, 7)}`,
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
    triggerEvent: trigger.triggerEvent || undefined,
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
  const extraContext = buildMergeGroupExtraContext({
    ...unblock.trigger,
    hasMergeGroupChecks: failingChecks.some((check) => check.source === "merge_group"),
  });
  return buildUnblockPrompt({
    snapshot: unblock.snapshot,
    targetMode,
    failingChecks,
    ...(threadNotes.length > 0 ? { unresolvedThreadNotes: threadNotes } : {}),
    ...omitUndefined({ extraContext }),
  }).promptText;
}

function handleEvaluateUnblock(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const headSha = String(payload.headSha ?? "");
  const reviewOnHold = isReviewOnHold(toVerdictComments(payload.comments), headSha);
  const { checks, rawLogsByCheckName } = buildUnblockChecks(payload.failingChecks, reviewOnHold);
  const failingChecks = normalizeFailingChecks(checks, rawLogsByCheckName);
  const work: Payload = reviewOnHold
    ? { ...payload, comments: [], reviewFindings: [], unresolvedThreads: [] }
    : payload;
  const payloadFile = nonBlankString(ctx.payloadFile);
  if (payloadFile !== undefined && Array.isArray(payload.failingChecks)) {
    writeFileSync(payloadFile, JSON.stringify({ ...work, failingChecks }), "utf8");
  }

  const trigger = readTrigger(payload);
  const { triggerEvent, failedHeadSha } = trigger;
  const attemptKey = computeAttemptKey({ headSha, failedHeadSha, triggerEvent });
  const rounds = readRounds(payload);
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
    snapshot,
    trigger,
    rounds,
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
    summaryMarkdown: eligible
      ? ""
      : renderStageStepSummary({
          stageId: "pull-request-unblocking",
          status: shouldEscalate ? "hold" : "skip",
          summary: `${status}: ${reason}`,
          detailsBody: `rounds=${priorRounds}/${maxRounds}`,
        }),
  };
}

function describeUnblockDetails(payload: Payload): string[] {
  const { branch, verificationCommand, escalationReason } = payload;
  const lines = [
    nonEmptyString(branch) && `Branch: \`${branch}\``,
    nonEmptyString(verificationCommand) && `Verification: \`${verificationCommand}\``,
    nonEmptyString(escalationReason) && `Escalation: ${escalationReason}`,
    ...(Array.isArray(payload.bulletItems) ? payload.bulletItems.map(String) : []),
  ];
  return lines.flatMap((line) => line || []);
}

function handleRenderUnblockComment(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const outcome = String(payload.outcome ?? payload.status ?? "info");
  const status = String(payload.status ?? outcome);
  const rawSha = payload.sha ?? payload.headSha;
  const sha = typeof rawSha === "string" ? rawSha : undefined;
  const bulletItems = describeUnblockDetails(payload);
  const markers = [payload.marker, payload.pushFailureMarker].map(nonBlankString);

  const rendered = renderUnblockStickyComment({
    heading: readTrimmedString(payload.heading) || `PR Unblock (${status})`,
    outcome,
    ...omitUndefined({ sha }),
    ...pickFields(payload, "string", ["summary"]),
    meta: {
      status,
      round: Number(payload.round ?? 0),
      ...(sha ? { sha } : {}),
    },
    ...(bulletItems.length > 0 ? { detailsSummary: "Details", bulletItems } : {}),
  });
  const body = [rendered, ...markers].filter((part) => part !== undefined).join("\n");

  writeRequestedOutputFile(payload, body);
  return {
    outputs: {
      "result-json": JSON.stringify({ length: body.length }),
      "comment-body": body,
    },
    summaryMarkdown: "",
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
