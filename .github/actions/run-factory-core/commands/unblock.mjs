/**
 * PR unblock subcommands for `run-factory-core`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  buildUnblockPrompt,
  evaluateUnblockEligibility,
  renderStageStepSummary,
  renderUnblockStickyComment,
  validateResolvedThreads,
} from "../../../../packages/factory-core/src/index.mjs";
import { readPayload } from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleEvaluateUnblock(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const decision = evaluateUnblockEligibility({
    unblockEnabled: Boolean(payload.unblockEnabled),
    ...(typeof payload.maxRounds === "number"
      ? { maxRounds: payload.maxRounds }
      : {}),
    headSha: String(payload.headSha ?? ""),
    prState: String(payload.prState ?? ""),
    isDraft: Boolean(payload.isDraft),
    isFork: Boolean(payload.isFork),
    isCrossRepository: Boolean(payload.isCrossRepository),
    headRepoFullName: String(payload.headRepoFullName ?? ""),
    baseRepoFullName: String(payload.baseRepoFullName ?? ""),
    labels: Array.isArray(payload.labels) ? payload.labels : [],
    labelsTruncated: Boolean(payload.labelsTruncated),
    ciStatusFailed: Boolean(payload.ciStatusFailed),
    pipelineOutcome: String(payload.pipelineOutcome ?? ""),
    unresolvedThreadCount:
      typeof payload.unresolvedThreadCount === "number"
        ? payload.unresolvedThreadCount
        : 0,
    ...(typeof payload.priorUnblockRounds === "number"
      ? { priorUnblockRounds: payload.priorUnblockRounds }
      : {}),
    ...(Array.isArray(payload.attemptedHeadShas)
      ? { attemptedHeadShas: payload.attemptedHeadShas }
      : {}),
    comments: Array.isArray(payload.comments) ? payload.comments : [],
  });
  const unblockPrompt = decision.eligible
    ? buildUnblockPrompt({
        prNumber: /** @type {string | number} */ (payload.prNumber ?? ""),
        headSha: String(payload.headSha ?? ""),
        baseRef: String(payload.baseRef ?? ""),
        headRef: String(payload.headRef ?? ""),
        round: decision.nextRound,
        maxRounds: decision.maxRounds,
        failingChecks: Array.isArray(payload.failingChecks)
          ? payload.failingChecks
          : [],
        reviewFindings: Array.isArray(payload.reviewFindings)
          ? payload.reviewFindings
          : [],
        unresolvedThreads: Array.isArray(payload.unresolvedThreads)
          ? payload.unresolvedThreads
          : [],
      })
    : "";
  return {
    outputs: {
      "result-json": JSON.stringify({ ...decision, prompt: unblockPrompt }),
      "unblock-status": decision.status,
      "unblock-eligible": String(decision.eligible),
      "unblock-should-escalate": String(decision.shouldEscalate),
      "unblock-round": String(decision.nextRound),
      "unblock-max-rounds": String(decision.maxRounds),
      "unblock-reason": decision.reason,
      "unblock-marker": decision.marker,
      "unblock-prompt": unblockPrompt,
    },
    summaryMarkdown: decision.eligible
      ? ""
      : renderStageStepSummary({
          stageId: "unblock",
          status: decision.shouldEscalate ? "hold" : "skip",
          summary: `${decision.status}: ${decision.reason}`,
          metrics: {
            status: decision.status,
            rounds: `${decision.priorRounds}/${decision.maxRounds}`,
            matchedHoldLabels: decision.matchedHoldLabels.join(",") || "none",
          },
        }),
  };
}

/** @param {Record<string, any>} ctx */
function handleRenderUnblockComment(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const body = renderUnblockStickyComment(/** @type {any} */ (payload));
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

/** @param {Record<string, any>} ctx */
function handleValidateResolvedThreads(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const trustedIds = Array.isArray(payload.trustedThreadIds)
    ? payload.trustedThreadIds.map((id) => String(id ?? ""))
    : [];
  const validation = validateResolvedThreads(payload.requested, trustedIds);
  return {
    outputs: {
      "result-json": JSON.stringify(validation),
      "validated-threads-json": JSON.stringify(validation.accepted),
      "rejected-thread-count": String(validation.rejected.length),
    },
    summaryMarkdown: "",
  };
}

export const UNBLOCK_COMMANDS = [
  ["evaluate-unblock", handleEvaluateUnblock],
  ["render-unblock-comment", handleRenderUnblockComment],
  ["validate-resolved-threads", handleValidateResolvedThreads],
];
