import fs from "node:fs";
import path from "node:path";

import { isUnblockVerificationRejected } from "#automation-core/capabilities/pull-request-unblocking";
import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";

import { agentOutsideCause, runOutsideCause } from "./automation-unblock-outside-cause.mjs";
import { readResolvedReviewPolicy } from "./automation-unblock-review-policy.mjs";
import { sanitizeFallback } from "./automation-unblock-text.mjs";

export const PUSH_FAILURE_MARKER_RE =
  /<!--\s*automation-unblock-push-failures:\s*(\d+)\s+head=([0-9a-f]{40})(\s+cause=outside)?\s*-->/giu;
export const MARKER_HEAD_RE = /\bhead=([0-9a-f]{40})\b/iu;
export const SHA_RE = /^[0-9a-f]{40}$/u;
export const FAILED_STATUSES = new Set(["push-failed", "closing-failed", "agent-failed"]);

function pushFailuresForHead(comments, headSha) {
  let maxCount = 0;
  let occurrences = 0;
  let allOutside = true;
  for (const comment of comments || []) {
    if (!isTrustedAutomationBotComment(comment) || typeof comment.body !== "string") {
      continue;
    }
    for (const match of comment.body.matchAll(PUSH_FAILURE_MARKER_RE)) {
      if (match[2].toLowerCase() !== headSha) continue;
      maxCount = Math.max(maxCount, Number.parseInt(match[1], 10));
      occurrences += 1;
      allOutside &&= match[3] !== undefined;
    }
  }
  return { count: Math.max(maxCount, occurrences), allOutside };
}

export function countPushFailuresForHead(comments, headSha) {
  return SHA_RE.test(headSha) ? pushFailuresForHead(comments, headSha).count : 0;
}

function resolveStaleBaseOutcome(staleBaseVerdict, staleBaseCommitSha, staleBaseMessage) {
  if (staleBaseVerdict === "exit-synced") {
    const shortSha = staleBaseCommitSha.slice(0, 7);
    const defaultSummary = shortSha
      ? `Merged base branch into PR branch (${shortSha}); awaiting fresh CI from synchronize.`
      : "Merged base branch into PR branch; awaiting fresh CI from synchronize.";
    return {
      status: "unblocked",
      summary: staleBaseMessage ? sanitizeFallback(staleBaseMessage, 300) : defaultSummary,
      escalationReason: "",
    };
  }
  if (staleBaseVerdict === "exit-no-work") {
    return {
      status: "skipped",
      summary: staleBaseMessage
        ? sanitizeFallback(staleBaseMessage, 300)
        : "PR branch is already up to date with base and no failing checks or unresolved threads remain.",
      escalationReason: "",
    };
  }
  if (staleBaseVerdict === "escalate-conflict") {
    return {
      status: "needs-session",
      summary:
        "Automatic stale-base merge hit a merge conflict; interactive session resolution is required.",
      escalationReason: sanitizeFallback(
        staleBaseMessage || "Merge conflict when syncing PR branch with base",
        300,
      ),
    };
  }
  return null;
}

function resolveStopReason(env, isMaxTurns) {
  if (env.PUSH_REJECTED_REASON) return env.PUSH_REJECTED_REASON;
  return isMaxTurns && env.PUSHED !== "true" ? "unblock agent exceeded max-turns cap" : "";
}

function classifyDirectArtifactStatus(data, env, hasPatch, escalationReason) {
  if (data.status === "needs-human") {
    return { status: "needs-human", escalationReason, outsideCause: "", summaryPrefix: "" };
  }
  if (data.status === "needs-session") {
    return {
      status: "needs-session",
      escalationReason,
      outsideCause: agentOutsideCause(data, {
        targetMode: env.TARGET_MODE,
        agentOutcome: env.AGENT_OUTCOME,
        hasPatch,
      }),
      summaryPrefix: "",
    };
  }
  const verificationPassed = data.verification_passed;
  if (isUnblockVerificationRejected({ verificationPassed, hasPatch })) {
    return {
      status: "needs-session",
      escalationReason:
        escalationReason ||
        `unverified fix: structured output verification_passed=${JSON.stringify(verificationPassed)}`,
      outsideCause: "",
      summaryPrefix: "",
    };
  }
  return null;
}

function classifyArtifactStatus(
  data,
  env,
  { hasPatch, pushFailed, closingFailed, isMaxTurns, resolvedThreadCount },
) {
  const escalationReason = String(data.escalation_reason || "");
  const stopReason = resolveStopReason(env, isMaxTurns);
  if (stopReason) {
    return {
      status: data.status === "needs-human" ? "needs-human" : "needs-session",
      escalationReason: escalationReason ? `${stopReason}: ${escalationReason}` : stopReason,
      outsideCause: "",
      summaryPrefix: "",
    };
  }
  const direct = classifyDirectArtifactStatus(data, env, hasPatch, escalationReason);
  if (direct) return direct;
  if (pushFailed) {
    return { status: "push-failed", escalationReason, outsideCause: "", summaryPrefix: "" };
  }
  if (closingFailed) {
    return {
      status: "closing-failed",
      escalationReason,
      outsideCause: "",
      summaryPrefix: "The run could not close all of the review threads. ",
    };
  }
  const status = env.PUSHED === "true" || resolvedThreadCount > 0 ? "unblocked" : "no-changes";
  return { status, escalationReason, outsideCause: "", summaryPrefix: "" };
}

function resolveArtifactOutcome(env, flags, defaultSummary) {
  const filePath = path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME);
  if (!fs.existsSync(filePath)) return null;
  const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const baseSummary = String(data.summary || defaultSummary);
  const closingFailed =
    !flags.hasPatch &&
    data.status !== "needs-human" &&
    data.status !== "needs-session" &&
    env.CLOSING_FAILED === "true" &&
    data.resolved_threads?.length > 0;
  const classified = classifyArtifactStatus(data, env, { ...flags, closingFailed });
  return {
    status: classified.status,
    summary: `${classified.summaryPrefix}${baseSummary}`,
    verificationCommand: String(data.verification_command || ""),
    escalationReason: classified.escalationReason,
    outsideCause: classified.outsideCause,
    closingFailed,
  };
}

function resolveEligibleWithoutArtifactOutcome(env, flags, base) {
  if (flags.isMaxTurns && env.PUSHED !== "true") {
    return {
      ...base,
      status: "needs-session",
      escalationReason: "unblock agent exceeded max-turns cap",
      summary: "Unblock agent exceeded max-turns cap without completing remediation",
    };
  }
  if (flags.agentLegFailed) {
    return {
      ...base,
      status: "agent-failed",
      summary: `Unblock agent failed (${sanitizeFallback(flags.failureClass || "other", 40)}) before returning a result; nothing was changed`,
    };
  }
  const status =
    env.PUSHED === "true" ? "unblocked" : flags.pushFailed ? "push-failed" : "no-changes";
  return { ...base, status };
}

export function resolveUnblockOutcome(env, flags) {
  const base = {
    status: env.EVAL_STATUS || "skipped",
    summary: env.REASON || "Skipped unblock run",
    verificationCommand: "",
    escalationReason: "",
    outsideCause: "",
    closingFailed: false,
  };
  if (flags.skippedInMergeQueue) {
    return {
      ...base,
      status: "skipped",
      summary: "Skipped unblock push because PR is already in the merge queue.",
    };
  }
  const staleBase = resolveStaleBaseOutcome(
    flags.staleBaseVerdict,
    flags.staleBaseCommitSha,
    flags.staleBaseMessage,
  );
  if (staleBase) return { ...base, ...staleBase };
  if (env.ELIGIBLE !== "true" && base.status === "push-failed") {
    return { ...base, summary: "Automatic stale-base merge failed before agent execution." };
  }
  if (env.ARTIFACT_NAME) {
    return resolveArtifactOutcome(env, flags, base.summary) ?? base;
  }
  return env.ELIGIBLE === "true" ? resolveEligibleWithoutArtifactOutcome(env, flags, base) : base;
}

function resolvePushNote(env, { agentLegFailed, failureClass, closingFailed }) {
  if (agentLegFailed) {
    return `unblock agent failed (${sanitizeFallback(failureClass || "other", 40)})`;
  }
  if (env.MINT_OUTCOME === "failure") return "OIDC push token mint failed";
  if (closingFailed) return "review threads could not be closed";
  return "exported patch was not pushed";
}

function resolveTargetHeadSha(env) {
  const rawOldHead = String(env.OLD_HEAD_SHA || "")
    .trim()
    .toLowerCase();
  if (SHA_RE.test(rawOldHead)) return rawOldHead;
  const markerHeadMatch = MARKER_HEAD_RE.exec(String(env.MARKER || ""));
  return markerHeadMatch ? markerHeadMatch[1].toLowerCase() : "";
}

export function evaluatePushFailureEscalation({ env, outcome, flags, comments }) {
  if (!FAILED_STATUSES.has(outcome.status)) {
    return { ...outcome, pushFailureMarker: "", pushFailureCapReached: false };
  }
  const pushNote = resolvePushNote(env, { ...flags, closingFailed: outcome.closingFailed });
  const targetHeadSha = resolveTargetHeadSha(env);
  if (!targetHeadSha) {
    return {
      ...outcome,
      escalationReason: outcome.escalationReason || pushNote,
      pushFailureMarker: "",
      pushFailureCapReached: false,
    };
  }
  const earlier = pushFailuresForHead(comments, targetHeadSha);
  const nextCount = earlier.count + 1;
  const cause = earlier.allOutside
    ? runOutsideCause({
        targetMode: env.TARGET_MODE,
        agentFailed: flags.agentLegFailed,
        harness: env.HARNESS,
        failureClass: flags.failureClass,
        mintOutcome: env.MINT_OUTCOME,
      })
    : "";
  const pushFailureMarker = `<!-- automation-unblock-push-failures: ${nextCount} head=${targetHeadSha}${cause && " cause=outside"} -->`;
  const pushFailureCapReached = nextCount >= readResolvedReviewPolicy(env).maxPushFailuresPerCommit;
  if (!pushFailureCapReached) {
    return { ...outcome, pushFailureMarker, pushFailureCapReached };
  }
  const shortSha = targetHeadSha.slice(0, 7);
  const escalationReason = outcome.escalationReason
    ? `${outcome.escalationReason}; ${pushNote} (${nextCount} attempts on head ${shortSha})`
    : `${pushNote} across ${nextCount} consecutive attempts on head ${shortSha}`;
  return {
    ...outcome,
    status: "needs-session",
    outsideCause: cause,
    escalationReason,
    pushFailureMarker,
    pushFailureCapReached,
  };
}
