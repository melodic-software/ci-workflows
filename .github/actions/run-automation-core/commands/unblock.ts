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
} from "#automation-core";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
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

function handleEvaluateUnblock(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const headSha = String(payload.headSha ?? "");
  const reviewOnHold = isReviewOnHold(toVerdictComments(payload.comments), headSha);
  const { checks, rawLogsByCheckName } = buildUnblockChecks(payload.failingChecks, reviewOnHold);
  const normalizedChecks = normalizeFailingChecks(checks, rawLogsByCheckName);
  const work = reviewOnHold
    ? { ...payload, comments: [], reviewFindings: [], unresolvedThreads: [] }
    : payload;
  if (
    typeof ctx.payloadFile === "string" &&
    ctx.payloadFile.trim() !== "" &&
    Array.isArray(payload.failingChecks)
  ) {
    writeFileSync(
      ctx.payloadFile,
      JSON.stringify({ ...work, failingChecks: normalizedChecks }),
      "utf8",
    );
  }

  const failedHeadSha = String(payload.failedHeadSha ?? "").trim();
  const failedRunId = String(payload.failedRunId ?? "").trim();
  const triggerEvent = String(payload.triggerEvent ?? "").trim();
  const mergeGroupBaseSha = String(payload.mergeGroupBaseSha ?? "").trim();
  const mergeStateStatus = String(payload.mergeStateStatus ?? "").trim();
  const staleBaseSyncMode = resolveStaleBaseSyncMode(
    typeof payload.staleBaseSync === "string" ? payload.staleBaseSync : undefined,
    triggerEvent,
  );
  const conflictAction = resolveConflictAction(
    typeof payload.conflictAction === "string" ? payload.conflictAction : undefined,
  );
  const attemptKey = computeAttemptKey({
    headSha,
    failedHeadSha,
    triggerEvent,
  });
  const maxRounds =
    typeof payload.maxRounds === "number" && payload.maxRounds >= 1
      ? Math.trunc(payload.maxRounds)
      : 3;
  const commentBodies = extractTrustedUnblockCommentBodies(payload.comments);
  const markerLookup = parseLatestUnblockMarker(commentBodies);
  const priorRounds = Math.max(
    typeof payload.pushedUnblockRounds === "number" ? payload.pushedUnblockRounds : 0,
    markerLookup.attempt ?? 0,
  );
  const labels = toStringArray(payload.labels);
  const threads = normalizeReviewThreads(work.unresolvedThreads);
  const isInMergeQueue = Boolean(payload.isInMergeQueue);
  const snapshot: PrSnapshotIR = {
    number: Number(payload.prNumber ?? 0),
    headSha,
    baseRef: String(payload.baseRef ?? "main"),
    state: toPrState(payload.prState),
    isDraft: Boolean(payload.isDraft),
    mergeable: toMergeableState(payload.mergeable, mergeStateStatus),
    reviewDecision: null,
    checks,
    unresolvedThreads: threads.filter((t) => !t.resolved),
    hadPreviousPassingCi: Boolean(payload.hadPreviousPassingCi),
    ownerGatePending: Boolean(payload.ownerGatePending),
    isInMergeQueue,
  };

  let eligible = false;
  let targetMode: "fix-checks" | "resolve-threads" | "rebase" | "none" = "none";
  let status = "skipped";
  let reason = "";
  let shouldEscalate = false;
  let deterministicOnly = false;
  let cooldownDecision: ReturnType<typeof evaluateUnblockEligibility>["cooldown"];
  const rawCooldown = payload.activeAuthorCooldownMinutes;
  const activeAuthorCooldownMinutes =
    typeof rawCooldown === "number" && Number.isFinite(rawCooldown)
      ? Math.trunc(rawCooldown)
      : typeof rawCooldown === "string" && /^\d+$/u.test(rawCooldown.trim())
        ? Number.parseInt(rawCooldown.trim(), 10)
        : undefined;
  const headCommitTimestamp =
    typeof payload.headCommitTimestamp === "string"
      ? payload.headCommitTimestamp.trim()
      : undefined;
  const headCommitAuthorLogin =
    typeof payload.headCommitAuthorLogin === "string"
      ? payload.headCommitAuthorLogin.trim()
      : undefined;
  const headCommitAuthorIsBot =
    typeof payload.headCommitAuthorIsBot === "boolean" ? payload.headCommitAuthorIsBot : undefined;
  const nowIso = typeof payload.nowIso === "string" ? payload.nowIso.trim() : undefined;
  const rawHealth = String(payload.baseBranchHealth ?? "")
    .trim()
    .toLowerCase();
  const baseBranchHealth: BaseBranchHealth =
    rawHealth === "green" || rawHealth === "red" ? rawHealth : "unknown";
  const isBreakGlassPr = Boolean(payload.isBreakGlassPr);

  if (!payload.unblockEnabled) {
    status = "skipped";
    reason = "pull-request-unblocking is disabled";
  } else if (payload.isCrossRepository || payload.isFork) {
    status = "skipped-fork";
    reason = "Cross-repository fork pull requests are not auto-unblocked";
  } else if (
    markerLookup.found &&
    markerLookup.sha &&
    attemptKey &&
    markerLookup.sha.toLowerCase() === attemptKey.toLowerCase()
  ) {
    status = "already-attempted-head";
    reason =
      attemptKey === headSha.trim().toLowerCase()
        ? `Unblock already attempted on HEAD ${headSha.slice(0, 7)}`
        : `Unblock already attempted for ${attemptKey}`;
  } else if (reviewOnHold && checks.length === 0) {
    reason = `Pull request review is on hold for HEAD ${headSha.slice(0, 7)}`;
  } else {
    const decision = evaluateUnblockEligibility({
      snapshot,
      labels,
      authorLogin: String(payload.authorLogin ?? ""),
      ...(typeof payload.authorIsBot === "boolean" ? { isBotAuthor: payload.authorIsBot } : {}),
      attemptCount: priorRounds,
      maxAttempts: maxRounds,
      trustedBots: toStringArray(payload.configuredReviewerBots),
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      syncStaleBase: staleBaseSyncMode === "merge",
      isInMergeQueue,
      baseBranchHealth,
      isBreakGlassPr,
      allowDeterministicDependabotFix:
        typeof payload.allowDeterministicDependabotFix === "boolean"
          ? payload.allowDeterministicDependabotFix
          : true,
      ...(headCommitTimestamp ? { headCommitTimestamp } : {}),
      ...(headCommitAuthorLogin ? { headCommitAuthorLogin } : {}),
      ...(headCommitAuthorIsBot === undefined ? {} : { headCommitAuthorIsBot }),
      ...(activeAuthorCooldownMinutes === undefined ? {} : { activeAuthorCooldownMinutes }),
      ...(triggerEvent ? { triggerEvent } : {}),
      ...(nowIso ? { nowIso } : {}),
    });
    eligible = decision.eligible;
    targetMode = decision.targetMode;
    reason = decision.reason;
    deterministicOnly = Boolean(decision.deterministicOnly);
    cooldownDecision = decision.cooldown;
    const alreadyHeld = hasHumanHoldLabel(labels);
    shouldEscalate =
      !eligible &&
      !alreadyHeld &&
      priorRounds >= maxRounds &&
      decision.reason.startsWith("Unblock attempt cap");
    status = eligible ? "eligible" : shouldEscalate ? "escalate-max-rounds" : "skipped";
  }

  const nextRound = eligible ? priorRounds + 1 : priorRounds;
  const marker = attemptKey ? formatUnblockRoundMarker(attemptKey, nextRound) : "";

  const hasAgentWork =
    snapshot.checks.some((check) => check.state === "FAILURE") ||
    snapshot.mergeable === "CONFLICTING" ||
    snapshot.unresolvedThreads.length > 0;
  const staleBasePlan = eligible
    ? evaluateStaleBaseSyncPlan({
        syncMode: staleBaseSyncMode,
        conflictAction,
        headRef: String(payload.headRef ?? ""),
        baseRef: snapshot.baseRef,
        mergeGroupBaseSha,
        isCrossRepository: Boolean(payload.isCrossRepository || payload.isFork),
        isInMergeQueue,
        prNumber: snapshot.number,
        hasAgentWork,
      })
    : { shouldMerge: false as const, reason: "PR is not eligible for unblock" };

  const threadNotes = Array.isArray(work.unresolvedThreads)
    ? work.unresolvedThreads.map((t) => {
        if (!t || typeof t !== "object") return String(t ?? "");
        const rec = t as Record<string, unknown>;
        return `${String(rec.path ?? "unknown")}: ${String(rec.body ?? "")}`;
      })
    : [];
  const extraContext = buildMergeGroupExtraContext({
    triggerEvent,
    failedRunId,
    failedHeadSha,
    mergeGroupBaseSha,
    hasMergeGroupChecks: normalizedChecks.some((check) => check.source === "merge_group"),
  });
  const promptArtifact = eligible
    ? buildUnblockPrompt({
        snapshot,
        targetMode,
        failingChecks: normalizedChecks,
        ...(threadNotes.length > 0 ? { unresolvedThreadNotes: threadNotes } : {}),
        ...(extraContext === undefined ? {} : { extraContext }),
      })
    : undefined;
  const unblockPrompt = promptArtifact?.promptText ?? "";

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
        baseBranchHealth,
        reason,
        ...(cooldownDecision === undefined ? {} : { cooldown: cooldownDecision }),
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

function handleRenderUnblockComment(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const outcome = String(payload.outcome ?? payload.status ?? "info");
  const heading =
    typeof payload.heading === "string" && payload.heading.trim() !== ""
      ? payload.heading.trim()
      : `PR Unblock (${String(payload.status ?? outcome)})`;
  const sha =
    typeof (payload.sha ?? payload.headSha) === "string"
      ? String(payload.sha ?? payload.headSha)
      : undefined;
  const detailsLines = [
    typeof payload.branch === "string" && payload.branch ? `Branch: \`${payload.branch}\`` : "",
    typeof payload.verificationCommand === "string" && payload.verificationCommand
      ? `Verification: \`${payload.verificationCommand}\``
      : "",
    typeof payload.escalationReason === "string" && payload.escalationReason
      ? `Escalation: ${payload.escalationReason}`
      : "",
    ...(Array.isArray(payload.bulletItems) ? payload.bulletItems.map((b) => String(b)) : []),
  ].filter(Boolean);
  const markerNote = [payload.marker, payload.pushFailureMarker]
    .filter((m): m is string => typeof m === "string" && m.trim() !== "")
    .join("\n");

  const rendered = renderUnblockStickyComment({
    heading,
    outcome,
    ...(sha === undefined ? {} : { sha }),
    ...(typeof payload.summary === "string" ? { summary: payload.summary } : {}),
    meta: {
      status: String(payload.status ?? outcome),
      round: Number(payload.round ?? 0),
      ...(sha ? { sha } : {}),
    },
    ...(detailsLines.length > 0 ? { detailsSummary: "Details", bulletItems: detailsLines } : {}),
  });
  const body = markerNote ? `${rendered}\n${markerNote}` : rendered;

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
