/**
 * PR merge-risk scoring, verdict reduction, and comment rendering subcommands.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  reducePrPipelineVerdicts,
  renderPrVerdictComment,
  renderStageStepSummary,
  scoreMergeRisk,
  shouldSkipSecurityReview,
  shouldSkipSpecVerify,
} from "#factory-core";
import { handleAwaitCodexFallback } from "./codex-fallback-wait.mjs";
import { loadPrVerdictArtifacts } from "./pr-verdict-artifacts.mjs";
import { readPayload } from "./shared.mjs";

const MAX_HIGH_RISK_FILES = 25;

/** @param {Record<string, any>} ctx */
function handleScoreMergeRisk(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const assessment = scoreMergeRisk(/** @type {any} */ (payload));
  const skipDecision = shouldSkipSpecVerify({
    files: /** @type {any} */ (payload.files ?? []),
    ...(Array.isArray(payload.skipPaths)
      ? { skipPaths: payload.skipPaths }
      : {}),
    filesTruncated: Boolean(payload.filesTruncated),
  });
  const securitySkipDecision = shouldSkipSecurityReview({
    files: /** @type {any} */ (payload.files ?? []),
    mergeRiskTier: assessment.tier,
    filesTruncated: Boolean(payload.filesTruncated),
    commitsTruncated: Boolean(payload.commitsTruncated),
  });
  const highRiskFiles = [
    ...new Set(
      assessment.signals.flatMap((signal) =>
        Array.isArray(signal.matchedPaths) ? signal.matchedPaths : [],
      ),
    ),
  ].slice(0, MAX_HIGH_RISK_FILES);
  return {
    outputs: {
      "result-json": JSON.stringify({
        assessment,
        specVerifySkip: skipDecision,
        securityReviewSkip: securitySkipDecision,
        highRiskFiles,
      }),
      "merge-risk-tier": assessment.tier,
      "merge-risk-score": String(assessment.score),
      "merge-risk-escalated": String(assessment.escalateToLlm),
      "high-risk-files": JSON.stringify(highRiskFiles),
      "spec-verify-skip": String(skipDecision.skip),
      "security-review-skip": String(securitySkipDecision.skip),
      "security-review-skip-reason": securitySkipDecision.skip
        ? securitySkipDecision.reason
        : "",
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "merge-risk",
      status: "pass",
      summary: `Deterministic merge risk: ${assessment.tier} (${assessment.score}/100)`,
      metrics: {
        tier: assessment.tier,
        score: assessment.score,
        escalateToLlm: assessment.escalateToLlm,
        filesAnalyzed: assessment.filesAnalyzed,
        specVerifySkip: skipDecision.skip,
        securityReviewSkip: securitySkipDecision.skip,
      },
    }),
  };
}

/** @param {Record<string, any>} ctx */
function handleRenderVerdictComment(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const body = renderPrVerdictComment(/** @type {any} */ (payload));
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

/** @param {Record<string, any>} payload */
function buildDegradationInput(payload) {
  const rawDeg =
    payload.degradation &&
    typeof payload.degradation === "object" &&
    !Array.isArray(payload.degradation)
      ? /** @type {Record<string, any>} */ (payload.degradation)
      : {};
  const hasAny =
    payload.degradation !== undefined ||
    payload.isSameRepo !== undefined ||
    payload.factoryLanesOff !== undefined ||
    payload.codeReviewDisabled !== undefined ||
    payload.securityReviewDisabled !== undefined ||
    payload.codeProviderDisabled !== undefined ||
    payload.securityProviderDisabled !== undefined ||
    payload.specProviderDisabled !== undefined ||
    payload.codexProviderDisabled !== undefined ||
    Array.isArray(payload.specLegOutcomes);
  if (!hasAny) return undefined;
  return {
    isSameRepo: Boolean(rawDeg.isSameRepo ?? payload.isSameRepo),
    factoryLanesOff: Boolean(rawDeg.factoryLanesOff ?? payload.factoryLanesOff),
    codeReviewDisabled: Boolean(
      rawDeg.codeReviewDisabled ?? payload.codeReviewDisabled,
    ),
    securityReviewDisabled: Boolean(
      rawDeg.securityReviewDisabled ?? payload.securityReviewDisabled,
    ),
    codeProviderDisabled: Boolean(
      rawDeg.codeProviderDisabled ?? payload.codeProviderDisabled,
    ),
    securityProviderDisabled: Boolean(
      rawDeg.securityProviderDisabled ?? payload.securityProviderDisabled,
    ),
    specProviderDisabled: Boolean(
      rawDeg.specProviderDisabled ?? payload.specProviderDisabled,
    ),
    codexProviderDisabled: Boolean(
      rawDeg.codexProviderDisabled ?? payload.codexProviderDisabled,
    ),
    specLegOutcomes: Array.isArray(rawDeg.specLegOutcomes)
      ? rawDeg.specLegOutcomes
      : Array.isArray(payload.specLegOutcomes)
        ? payload.specLegOutcomes
        : [],
  };
}

/** @param {Record<string, any>} ctx */
function handleReducePrVerdicts(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const partitionSummary =
    payload.partitionSummaryFile &&
    existsSync(String(payload.partitionSummaryFile))
      ? JSON.parse(readFileSync(String(payload.partitionSummaryFile), "utf8"))
      : payload.partitionSummary &&
          typeof payload.partitionSummary === "object" &&
          !Array.isArray(payload.partitionSummary)
        ? payload.partitionSummary
        : { shards: [], coverage_mode: "full" };
  const shards = Array.isArray(partitionSummary.shards)
    ? partitionSummary.shards
    : [];

  const {
    codeVerdictsByShard,
    securityVerdictsByShard,
    codeShardFailureClasses,
    securityShardFailureClasses,
    specArtifactData,
  } = loadPrVerdictArtifacts({
    shards,
    outputsDir: String(payload.structuredOutputsDir ?? ""),
    otelDir: String(payload.otelOutputsDir ?? ""),
    runAttempt: String(payload.runAttempt ?? "1"),
  });

  let comments = Array.isArray(payload.comments) ? payload.comments : [];
  if (
    comments.length === 0 &&
    typeof payload.commentsFile === "string" &&
    payload.commentsFile !== "" &&
    existsSync(payload.commentsFile)
  ) {
    try {
      const parsedComments = JSON.parse(
        readFileSync(payload.commentsFile, "utf8"),
      );
      if (Array.isArray(parsedComments)) comments = parsedComments;
    } catch {
      comments = [];
    }
  }

  const hasCodexConfig =
    payload.codexFallback !== undefined ||
    typeof payload.expectedCodexBotId === "number" ||
    Boolean(payload.commentsFile) ||
    Array.isArray(payload.comments);
  const rawCodex =
    payload.codexFallback &&
    typeof payload.codexFallback === "object" &&
    !Array.isArray(payload.codexFallback)
      ? /** @type {Record<string, any>} */ (payload.codexFallback)
      : {};
  const codexFallback = hasCodexConfig
    ? {
        comments: Array.isArray(rawCodex.comments)
          ? rawCodex.comments
          : comments,
        expectedBotUserId:
          typeof rawCodex.expectedBotUserId === "number"
            ? rawCodex.expectedBotUserId
            : typeof payload.expectedCodexBotId === "number"
              ? payload.expectedCodexBotId
              : CODEX_BOT_USER_ID,
        expectedBotLogin:
          typeof rawCodex.expectedBotLogin === "string" &&
          rawCodex.expectedBotLogin !== ""
            ? rawCodex.expectedBotLogin
            : typeof payload.expectedCodexBotLogin === "string" &&
                payload.expectedCodexBotLogin !== ""
              ? payload.expectedCodexBotLogin
              : CODEX_BOT_USER_LOGIN,
        codeClaudeDisabled: Boolean(
          rawCodex.codeClaudeDisabled ?? payload.codeClaudeDisabled,
        ),
        securityClaudeDisabled: Boolean(
          rawCodex.securityClaudeDisabled ?? payload.securityClaudeDisabled,
        ),
        codeLegOutcomes: Array.isArray(rawCodex.codeLegOutcomes)
          ? rawCodex.codeLegOutcomes
          : Array.isArray(payload.codeLegOutcomes)
            ? payload.codeLegOutcomes
            : [],
        securityLegOutcomes: Array.isArray(rawCodex.securityLegOutcomes)
          ? rawCodex.securityLegOutcomes
          : Array.isArray(payload.securityLegOutcomes)
            ? payload.securityLegOutcomes
            : [],
        codeShardFailureClasses: {
          ...codeShardFailureClasses,
          ...(rawCodex.codeShardFailureClasses &&
          typeof rawCodex.codeShardFailureClasses === "object"
            ? rawCodex.codeShardFailureClasses
            : {}),
        },
        securityShardFailureClasses: {
          ...securityShardFailureClasses,
          ...(rawCodex.securityShardFailureClasses &&
          typeof rawCodex.securityShardFailureClasses === "object"
            ? rawCodex.securityShardFailureClasses
            : {}),
        },
      }
    : undefined;

  const degradation = buildDegradationInput(payload);
  const reduced = reducePrPipelineVerdicts({
    headSha: String(payload.headSha ?? ""),
    ctxResult: String(payload.ctxResult ?? ""),
    stage: String(payload.stage ?? "all"),
    runCodeReview: Boolean(payload.runCodeReview),
    runSecurityReview: Boolean(payload.runSecurityReview),
    runSpecVerify: Boolean(payload.runSpecVerify),
    specEnabled: Boolean(payload.specEnabled),
    specSkip: Boolean(payload.specSkip),
    specMode: String(payload.specMode ?? ""),
    securitySkipReason: String(payload.securitySkipReason ?? ""),
    shards,
    expectedCoverageMode: partitionSummary.coverage_mode || "full",
    codeVerdictsByShard,
    securityVerdictsByShard,
    specResult: String(payload.specResult ?? "skipped"),
    specArtifactData,
    dependabotTier: String(payload.dependabotTier ?? "not-dependabot"),
    ...(codexFallback ? { codexFallback } : {}),
    ...(degradation ? { isSameRepo: degradation.isSameRepo, degradation } : {}),
  });

  return {
    outputs: {
      "result-json": JSON.stringify(reduced),
    },
    summaryMarkdown: "",
  };
}

export const PR_VERDICT_COMMANDS = [
  ["score-merge-risk", handleScoreMergeRisk],
  ["render-verdict-comment", handleRenderVerdictComment],
  ["reduce-pr-verdicts", handleReducePrVerdicts],
];

export const PR_VERDICT_ASYNC_COMMANDS = [
  ["await-codex-fallback", handleAwaitCodexFallback],
];
