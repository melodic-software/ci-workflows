/**
 * PR unblock subcommands for `run-automation-core`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  buildUnblockPrompt,
  type CheckRunIR,
  evaluateUnblockEligibility,
  hasHumanHoldLabel,
  isReviewOnHold,
  isReviewVerdictCheck,
  type MergeableState,
  normalizeFailingChecks,
  type PrSnapshotIR,
  parseLatestUnblockMarker,
  renderStageStepSummary,
  renderUnblockStickyComment,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./shared.ts";
import {
  handleValidateResolvedThreads,
  normalizeReviewThreads,
  toStringArray,
} from "./unblock-validate.ts";

/**
 * Order the evidence for `elideCiLog`, which keeps error lines and the last lines:
 * failures, then the job log, then the other annotations on a single line, so that
 * they cannot take the places of the end of the log.
 */
function extractRawLog(rec: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  if (typeof rec.excerpt === "string" && rec.excerpt) parts.push(rec.excerpt);
  if (typeof rec.logTail === "string" && rec.logTail) parts.push(rec.logTail);
  if (typeof rec.text === "string" && rec.text) parts.push(rec.text);
  if (typeof rec.summary === "string" && rec.summary) parts.push(rec.summary);
  const failures: string[] = [];
  const others: string[] = [];
  if (Array.isArray(rec.annotations)) {
    for (const ann of rec.annotations) {
      if (ann && typeof ann === "object" && "message" in ann) {
        const { annotation_level: level, message } = ann as {
          readonly annotation_level?: unknown;
          readonly message?: unknown;
        };
        const text = String(message ?? "");
        if (level === "failure") {
          failures.push(
            ...text
              .split(/\r?\n/u)
              .filter((line) => line.trim() !== "")
              .map((line) => `##[error]${line}`),
          );
        } else {
          others.push(text);
        }
      }
    }
  }
  parts.push(...failures);
  if (typeof rec.rawLog === "string" && rec.rawLog) parts.push(rec.rawLog);
  if (others.length > 0) {
    parts.push(
      `Other annotations: ${others.join(" | ")}`.replaceAll(/\s+/gu, " "),
    );
  }
  return parts.join("\n");
}

function buildUnblockChecks(
  rawChecks: unknown,
  reviewOnHold: boolean,
): {
  readonly checks: readonly CheckRunIR[];
  readonly rawLogsByCheckName: Readonly<Record<string, string>>;
} {
  if (!Array.isArray(rawChecks)) {
    return { checks: [], rawLogsByCheckName: {} };
  }
  const checks: CheckRunIR[] = [];
  const rawLogsByCheckName: Record<string, string> = {};
  for (const item of rawChecks) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? "check");
    if (reviewOnHold && isReviewVerdictCheck(name)) continue;
    const conclusion = String(
      rec.state ?? rec.conclusion ?? "FAILURE",
    ).toUpperCase();
    const state: CheckRunIR["state"] =
      conclusion === "SUCCESS" ||
      conclusion === "SKIPPED" ||
      conclusion === "NEUTRAL" ||
      conclusion === "PENDING"
        ? conclusion
        : "FAILURE";
    const url =
      typeof (rec.url ?? rec.htmlUrl ?? rec.detailsUrl) === "string"
        ? String(rec.url ?? rec.htmlUrl ?? rec.detailsUrl)
        : undefined;
    checks.push({
      name,
      kind: rec.kind === "code-review-gate" ? "code-review-gate" : "check",
      state,
      ...(url ? { url } : {}),
    });
    const log = extractRawLog(rec);
    if (log) {
      rawLogsByCheckName[name] = log;
    }
  }
  return { checks, rawLogsByCheckName };
}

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

function toMergeableState(raw: unknown): MergeableState {
  const s = String(raw ?? "UNKNOWN").toUpperCase();
  if (s === "MERGEABLE" || s === "CONFLICTING") return s;
  return "UNKNOWN";
}

function handleEvaluateUnblock(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const headSha = String(payload.headSha ?? "");
  const reviewOnHold = isReviewOnHold(
    toVerdictComments(payload.comments),
    headSha,
  );
  const { checks, rawLogsByCheckName } = buildUnblockChecks(
    payload.failingChecks,
    reviewOnHold,
  );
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

  const maxRounds =
    typeof payload.maxRounds === "number" && payload.maxRounds >= 1
      ? Math.trunc(payload.maxRounds)
      : 3;
  const commentBodies = Array.isArray(payload.comments)
    ? payload.comments.map((c) =>
        typeof c === "string"
          ? c
          : c && typeof c === "object" && "body" in c
            ? String((c as { readonly body?: unknown }).body ?? "")
            : "",
      )
    : [];
  const markerLookup = parseLatestUnblockMarker(commentBodies);
  const priorRounds =
    typeof payload.priorUnblockRounds === "number"
      ? payload.priorUnblockRounds
      : (markerLookup.attempt ?? 0);
  const labels = toStringArray(payload.labels);
  const threads = normalizeReviewThreads(work.unresolvedThreads);
  const snapshot: PrSnapshotIR = {
    number: Number(payload.prNumber ?? 0),
    headSha,
    baseRef: String(payload.baseRef ?? "main"),
    state: toPrState(payload.prState),
    isDraft: Boolean(payload.isDraft),
    mergeable: toMergeableState(payload.mergeable),
    reviewDecision: null,
    checks,
    unresolvedThreads: threads.filter((t) => !t.resolved),
    hadPreviousPassingCi: Boolean(payload.hadPreviousPassingCi),
    ownerGatePending: Boolean(payload.ownerGatePending),
  };

  let eligible = false;
  let targetMode: "fix-checks" | "resolve-threads" | "rebase" | "none" = "none";
  let status = "skipped";
  let reason = "";
  let shouldEscalate = false;

  if (!payload.unblockEnabled) {
    status = "skipped-disabled";
    reason = "pull-request-unblocking is disabled";
  } else if (payload.isCrossRepository || payload.isFork) {
    status = "skipped-fork";
    reason = "Cross-repository fork pull requests are not auto-unblocked";
  } else if (
    markerLookup.found &&
    markerLookup.sha &&
    headSha &&
    markerLookup.sha.toLowerCase() === headSha.toLowerCase()
  ) {
    status = "already-attempted-head";
    reason = `Unblock already attempted on HEAD ${headSha.slice(0, 7)}`;
  } else if (reviewOnHold && checks.length === 0) {
    reason = `Pull request review is on hold for HEAD ${headSha.slice(0, 7)}`;
  } else {
    const decision = evaluateUnblockEligibility({
      snapshot,
      labels,
      authorLogin: String(payload.authorLogin ?? ""),
      attemptCount: priorRounds,
      maxAttempts: maxRounds,
      trustedBots: toStringArray(payload.configuredReviewerBots),
    });
    eligible = decision.eligible;
    targetMode = decision.targetMode;
    reason = decision.reason;
    shouldEscalate = priorRounds >= maxRounds || hasHumanHoldLabel(labels);
    status = eligible
      ? "eligible"
      : shouldEscalate
        ? "escalate-max-rounds"
        : "skipped";
  }

  const nextRound = eligible ? priorRounds + 1 : priorRounds;
  const marker = headSha
    ? `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${headSha} attempt=${nextRound} -->`
    : "";

  const threadNotes = Array.isArray(work.unresolvedThreads)
    ? work.unresolvedThreads.map((t) => {
        if (!t || typeof t !== "object") return String(t ?? "");
        const rec = t as Record<string, unknown>;
        return `${String(rec.path ?? "unknown")}: ${String(rec.body ?? "")}`;
      })
    : [];
  const promptArtifact = eligible
    ? buildUnblockPrompt({
        snapshot,
        targetMode,
        failingChecks: normalizedChecks,
        ...(threadNotes.length > 0
          ? { unresolvedThreadNotes: threadNotes }
          : {}),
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
        reason,
        marker,
        prompt: unblockPrompt,
      }),
      "unblock-status": status,
      "unblock-eligible": String(eligible),
      "unblock-should-escalate": String(shouldEscalate),
      "unblock-round": String(nextRound),
      "unblock-max-rounds": String(maxRounds),
      "unblock-reason": reason,
      "unblock-marker": marker,
      "unblock-prompt": unblockPrompt,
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

function handleRenderUnblockComment(
  ctx: CommandExecutionContext,
): CommandResult {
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
    typeof payload.branch === "string" && payload.branch
      ? `Branch: \`${payload.branch}\``
      : "",
    typeof payload.verificationCommand === "string" &&
    payload.verificationCommand
      ? `Verification: \`${payload.verificationCommand}\``
      : "",
    typeof payload.escalationReason === "string" && payload.escalationReason
      ? `Escalation: ${payload.escalationReason}`
      : "",
    ...(Array.isArray(payload.bulletItems)
      ? payload.bulletItems.map((b) => String(b))
      : []),
  ].filter(Boolean);
  const markerNote = [payload.marker, payload.pushFailureMarker]
    .filter((m): m is string => typeof m === "string" && m.trim() !== "")
    .join("\n");

  const rendered = renderUnblockStickyComment({
    heading,
    outcome,
    ...(sha !== undefined ? { sha } : {}),
    ...(typeof payload.summary === "string"
      ? { summary: payload.summary }
      : {}),
    meta: {
      status: String(payload.status ?? outcome),
      round: Number(payload.round ?? 0),
      ...(sha ? { sha } : {}),
    },
    ...(detailsLines.length > 0
      ? { detailsSummary: "Details", bulletItems: detailsLines }
      : {}),
  });
  const body = markerNote ? `${rendered}\n${markerNote}` : rendered;

  if (
    typeof payload.outputFile === "string" &&
    payload.outputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.outputFile), { recursive: true });
    writeFileSync(payload.outputFile, body, "utf8");
  }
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
