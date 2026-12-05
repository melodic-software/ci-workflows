/**
 * PR unblock subcommands for `run-factory-core`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  buildUnblockPrompt,
  evaluateAutoResolvableThreads,
  evaluateUnblockEligibility,
  normalizeFailingChecks,
  renderStageStepSummary,
  renderUnblockStickyComment,
  validateResolvedThreads,
} from "../../../../packages/factory-core/src/index.mjs";
import { readPayload } from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleEvaluateUnblock(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const normalizedChecks = normalizeFailingChecks(
    Array.isArray(payload.failingChecks) ? payload.failingChecks : [],
  );
  if (
    typeof ctx.payloadFile === "string" &&
    ctx.payloadFile.trim() !== "" &&
    Array.isArray(payload.failingChecks)
  ) {
    writeFileSync(
      ctx.payloadFile,
      JSON.stringify({ ...payload, failingChecks: normalizedChecks }),
      "utf8",
    );
  }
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
        failingChecks: normalizedChecks,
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
  const hasPayload = Boolean(ctx.payloadFile || ctx.payload !== undefined);
  const payload = hasPayload ? readPayload(ctx.payloadFile, ctx.payload) : {};
  const outputFile = String(
    payload.outputFile ?? process.env.FACTORY_UNBLOCK_OUTPUT_FILE ?? "",
  ).trim();
  const contextFile = String(
    payload.contextFile ?? process.env.FACTORY_UNBLOCK_CONTEXT_FILE ?? "",
  ).trim();

  if (outputFile !== "" || contextFile !== "") {
    if (
      outputFile === "" ||
      contextFile === "" ||
      !existsSync(outputFile) ||
      !existsSync(contextFile)
    ) {
      return {
        outputs: {
          "result-json": JSON.stringify({
            accepted: [],
            rejected: [],
            skippedReason: "missing-artifact-file",
          }),
          "validated-threads-json": "[]",
          "rejected-thread-count": "0",
          "skipped-reason": "missing-artifact-file",
        },
        summaryMarkdown: "",
      };
    }
    const output = JSON.parse(readFileSync(outputFile, "utf8"));
    const context = JSON.parse(readFileSync(contextFile, "utf8"));
    const hasPatch =
      typeof payload.hasPatch === "boolean"
        ? payload.hasPatch
        : process.env.FACTORY_UNBLOCK_HAS_PATCH === "true";
    const pushed =
      typeof payload.pushed === "boolean"
        ? payload.pushed
        : process.env.FACTORY_UNBLOCK_PUSHED === "true";
    const result = evaluateAutoResolvableThreads({
      output,
      unresolvedThreads: Array.isArray(context.unresolvedThreads)
        ? context.unresolvedThreads
        : [],
      configuredTrustedBots: Array.isArray(context.configuredReviewerBots)
        ? context.configuredReviewerBots
        : [],
      hasPatch,
      pushed,
    });
    return {
      outputs: {
        "result-json": JSON.stringify(result),
        "validated-threads-json": JSON.stringify(result.accepted),
        "rejected-thread-count": String(result.rejected.length),
        "skipped-reason": result.skippedReason,
      },
      summaryMarkdown: "",
    };
  }

  if (payload.output !== undefined) {
    const result = evaluateAutoResolvableThreads({
      output: payload.output,
      unresolvedThreads: Array.isArray(payload.unresolvedThreads)
        ? payload.unresolvedThreads
        : [],
      configuredTrustedBots: Array.isArray(payload.configuredTrustedBots)
        ? payload.configuredTrustedBots
        : [],
      hasPatch: Boolean(payload.hasPatch),
      pushed: Boolean(payload.pushed),
    });
    return {
      outputs: {
        "result-json": JSON.stringify(result),
        "validated-threads-json": JSON.stringify(result.accepted),
        "rejected-thread-count": String(result.rejected.length),
        "skipped-reason": result.skippedReason,
      },
      summaryMarkdown: "",
    };
  }

  const trustedIds = Array.isArray(payload.trustedThreadIds)
    ? payload.trustedThreadIds.map((id) => String(id ?? ""))
    : [];
  const validation = validateResolvedThreads(payload.requested, trustedIds);
  return {
    outputs: {
      "result-json": JSON.stringify(validation),
      "validated-threads-json": JSON.stringify(validation.accepted),
      "rejected-thread-count": String(validation.rejected.length),
      "skipped-reason": "",
    },
    summaryMarkdown: "",
  };
}

export const UNBLOCK_COMMANDS = [
  ["evaluate-unblock", handleEvaluateUnblock],
  ["render-unblock-comment", handleRenderUnblockComment],
  ["validate-resolved-threads", handleValidateResolvedThreads],
];
