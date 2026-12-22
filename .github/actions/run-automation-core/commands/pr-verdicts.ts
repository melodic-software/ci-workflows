/**
 * PR merge-risk scoring, D6 overlap detection, verdict reduction, and comment subcommands.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  detectOpenPrOverlap,
  isSecuritySensitiveChange,
  reducePrPipelineVerdicts,
  renderPrVerdictComment,
  renderStageStepSummary,
  type StickyCardLink,
  type StickyPartitionRow,
  sanitizeJudgeProvenance,
  scoreMergeRisk,
  shouldSkipSecurityReview,
  shouldSkipSpecVerify,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { handleAwaitCodexFallback } from "./codex-fallback-wait.ts";
import {
  listPartitions,
  loadPrVerdictArtifacts,
  readPartitionSummary,
  resolveSemanticClassifierOutcomeFromPayload,
} from "./pr-verdict-artifacts.ts";
import { renderVerdictCommentIfRequested } from "./pr-verdict-comment.ts";
import {
  mergeCachedCodePartitions,
  readStagedIncrementalPlan,
  writeReviewStateIfRequested,
} from "./pr-verdict-incremental.ts";
import {
  buildDegradationInput,
  normalizeCodexComments,
  normalizeLegOutcomes,
  normalizeOpenPrList,
  normalizePrFiles,
  toCoverageMode,
  toFailureClassMap,
  toStringArray,
} from "./pr-verdict-normalize.ts";
import { readPayload } from "./shared.ts";

const MAX_HIGH_RISK_FILES = 25;

function handleScoreMergeRisk(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const files = normalizePrFiles(payload.files);
  const assessment = scoreMergeRisk({
    files,
    ...(typeof payload.commitsCount === "number"
      ? { commitsCount: payload.commitsCount }
      : {}),
    filesTruncated: Boolean(payload.filesTruncated),
    commitsTruncated: Boolean(payload.commitsTruncated),
    ...(Array.isArray(payload.escalateOn)
      ? { escalateOn: toStringArray(payload.escalateOn) }
      : {}),
  });
  const skipDecision = shouldSkipSpecVerify({
    files,
    ...(Array.isArray(payload.skipPaths)
      ? { skipPaths: toStringArray(payload.skipPaths) }
      : {}),
    filesTruncated: Boolean(payload.filesTruncated),
    ...(typeof payload.hasLinkedIssueCriteria === "boolean"
      ? { hasLinkedIssueCriteria: payload.hasLinkedIssueCriteria }
      : {}),
    ...(typeof payload.linkedIssueCriteriaCount === "number"
      ? { linkedIssueCriteriaCount: payload.linkedIssueCriteriaCount }
      : {}),
  });
  const securitySkipDecision = shouldSkipSecurityReview({
    files,
    mergeRiskTier: assessment.tier,
    filesTruncated: Boolean(payload.filesTruncated),
    commitsTruncated: Boolean(payload.commitsTruncated),
  });
  const highRiskFiles = [
    ...new Set(assessment.signals.flatMap((signal) => signal.matchedPaths)),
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
      "security-sensitive": String(
        isSecuritySensitiveChange({
          files,
          filesTruncated: Boolean(payload.filesTruncated),
        }),
      ),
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
      detailsBody: `files=${assessment.filesAnalyzed}, escalateToLlm=${String(assessment.escalateToLlm)}, specSkip=${String(skipDecision.skip)}, securitySkip=${String(securitySkipDecision.skip)}`,
    }),
  };
}

function handleDetectOpenPrOverlap(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const overlap = detectOpenPrOverlap({
    currentPrNumber: Number(payload.currentPrNumber ?? payload.prNumber ?? 0),
    changedFiles: toStringArray(payload.changedFiles),
    openPrs: normalizeOpenPrList(payload.openPullRequests),
  });
  return {
    outputs: {
      "result-json": JSON.stringify(overlap),
      "overlap-findings-json": JSON.stringify(overlap),
      "overlap-detected": String(overlap.hasOverlap),
      "overlap-count": String(overlap.matches.length),
    },
    summaryMarkdown: overlap.hasOverlap ? overlap.summaryMarkdown : "",
  };
}

/** The hidden line that `bump-versions` reads; a missing commit, verdict or count never reads as clean. */
function verdictCommentMeta(
  payload: Readonly<Record<string, unknown>>,
  sha: string,
  outcome: string,
): Readonly<Record<string, string>> {
  return {
    sha: sha || "unknown",
    outcome,
    code: String(payload.codeVerdict || "unknown"),
    code_findings: String(payload.codeFindingsCount ?? "unknown"),
    code_provenance: String(payload.codeProvenance || "none"),
    security: String(payload.securityVerdict || "unknown"),
    security_findings: String(payload.securityFindingsCount ?? "unknown"),
    security_provenance: String(payload.securityProvenance || "none"),
  };
}

function handleRenderVerdictComment(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const outcome = String(payload.outcome ?? "info");
  const heading =
    typeof payload.heading === "string" && payload.heading.trim() !== ""
      ? payload.heading.trim()
      : `PR Review Verdict (${outcome})`;
  const sha =
    typeof (payload.sha ?? payload.headSha) === "string"
      ? String(payload.sha ?? payload.headSha)
      : undefined;
  const partitions = Array.isArray(payload.partitions)
    ? (payload.partitions as readonly StickyPartitionRow[])
    : undefined;
  const links = Array.isArray(payload.links)
    ? (payload.links as readonly StickyCardLink[])
    : undefined;
  const judgeProvenance = sanitizeJudgeProvenance(payload.judgeProvenance);

  const body = renderPrVerdictComment({
    heading,
    outcome,
    meta: verdictCommentMeta(payload, sha ?? "", outcome),
    ...(sha !== undefined ? { sha } : {}),
    ...(typeof payload.summary === "string"
      ? { summary: payload.summary }
      : {}),
    ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
    ...(partitions !== undefined ? { partitions } : {}),
    ...(links !== undefined ? { links } : {}),
    ...(typeof payload.detailsSummary === "string"
      ? { detailsSummary: payload.detailsSummary }
      : {}),
    ...(typeof payload.detailsBody === "string"
      ? { detailsBody: payload.detailsBody }
      : {}),
  });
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

function handleReducePrVerdicts(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const partitionSummary = readPartitionSummary(payload);
  const partitions = listPartitions(partitionSummary);

  const artifacts = loadPrVerdictArtifacts({
    partitions,
    outputsDir: String(payload.structuredOutputsDir ?? ""),
    otelDir: String(payload.otelOutputsDir ?? ""),
    runAttempt: String(payload.runAttempt ?? "1"),
  });

  let comments = normalizeCodexComments(payload.comments);
  if (
    comments.length === 0 &&
    typeof payload.commentsFile === "string" &&
    payload.commentsFile !== "" &&
    existsSync(payload.commentsFile)
  ) {
    try {
      const parsed = JSON.parse(
        readFileSync(payload.commentsFile, "utf8"),
      ) as unknown;
      comments = normalizeCodexComments(parsed);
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
      ? (payload.codexFallback as Record<string, unknown>)
      : {};
  const codexFallback = hasCodexConfig
    ? {
        comments: Array.isArray(rawCodex.comments)
          ? normalizeCodexComments(rawCodex.comments)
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
        baseChangedAt:
          typeof rawCodex.baseChangedAt === "string" ||
          rawCodex.baseChangedAt === null
            ? rawCodex.baseChangedAt
            : undefined,
        codeClaudeDisabled: Boolean(
          rawCodex.codeClaudeDisabled ?? payload.codeClaudeDisabled,
        ),
        securityClaudeDisabled: Boolean(
          rawCodex.securityClaudeDisabled ?? payload.securityClaudeDisabled,
        ),
        codeLegOutcomes: normalizeLegOutcomes(
          rawCodex.codeLegOutcomes ?? payload.codeLegOutcomes,
        ),
        securityLegOutcomes: normalizeLegOutcomes(
          rawCodex.securityLegOutcomes ?? payload.securityLegOutcomes,
        ),
        codePartitionFailureClasses: toFailureClassMap(
          artifacts.codePartitionFailureClasses,
          rawCodex.codePartitionFailureClasses,
        ),
        securityPartitionFailureClasses: toFailureClassMap(
          artifacts.securityPartitionFailureClasses,
          rawCodex.securityPartitionFailureClasses,
        ),
        securityFindingOnHead:
          typeof rawCodex.securityFindingOnHead === "boolean"
            ? rawCodex.securityFindingOnHead
            : true,
      }
    : undefined;

  const degradation = buildDegradationInput(payload);
  const incrementalPlan = readStagedIncrementalPlan(payload);
  const expectedCoverageMode = toCoverageMode(partitionSummary.coverage_mode);
  const headSha = String(payload.headSha ?? "");
  const codeVerdictsByPartition = mergeCachedCodePartitions({
    partitions,
    baseVerdicts: artifacts.codeVerdictsByPartition,
    plan: incrementalPlan,
    headSha,
    expectedCoverageMode,
  });
  const semanticClassifierOutcome = resolveSemanticClassifierOutcomeFromPayload(
    payload,
    headSha,
    artifacts.classifierArtifactData,
  );
  const reduced = reducePrPipelineVerdicts({
    headSha,
    ctxResult: String(payload.ctxResult ?? ""),
    stage: String(payload.stage ?? "all"),
    runCodeReview: Boolean(payload.runCodeReview),
    runSecurityReview: Boolean(payload.runSecurityReview),
    runSpecVerify: Boolean(payload.runSpecVerify),
    specEnabled: Boolean(payload.specEnabled),
    specSkip: Boolean(payload.specSkip),
    specMode: String(payload.specMode ?? ""),
    securitySkipReason: String(payload.securitySkipReason ?? ""),
    securitySensitive:
      typeof payload.securitySensitive !== "boolean" ||
      payload.securitySensitive,
    partitions,
    expectedCoverageMode,
    codeVerdictsByPartition,
    securityVerdictsByPartition: artifacts.securityVerdictsByPartition,
    specResult: String(payload.specResult ?? "skipped"),
    specArtifactData: artifacts.specArtifactData,
    dependabotTier: String(payload.dependabotTier ?? "not-dependabot"),
    ...(codexFallback ? { codexFallback } : {}),
    ...(degradation ? { isSameRepo: degradation.isSameRepo, degradation } : {}),
    ...(artifacts.judgeProvenanceByStage !== undefined
      ? { judgeProvenanceByStage: artifacts.judgeProvenanceByStage }
      : {}),
    ...(incrementalPlan?.codeCarriedForward
      ? { codeCarriedForward: incrementalPlan.codeCarriedForward }
      : {}),
    ...(incrementalPlan?.securityCarriedForward
      ? { securityCarriedForward: incrementalPlan.securityCarriedForward }
      : {}),
    ...(semanticClassifierOutcome !== undefined
      ? { semanticClassifierOutcome }
      : {}),
  });
  writeReviewStateIfRequested({
    payload,
    partitionSummary,
    partitions,
    codeVerdicts: codeVerdictsByPartition,
    securityVerdicts: artifacts.securityVerdictsByPartition,
    reduced,
    plan: incrementalPlan,
  });
  renderVerdictCommentIfRequested(payload, reduced, headSha);

  return {
    outputs: {
      "result-json": JSON.stringify(reduced),
    },
    summaryMarkdown: "",
  };
}

export const PR_VERDICT_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["score-merge-risk", handleScoreMergeRisk],
  ["detect-open-pr-overlap", handleDetectOpenPrOverlap],
  ["render-verdict-comment", handleRenderVerdictComment],
  ["reduce-pr-verdicts", handleReducePrVerdicts],
];

export const PR_VERDICT_ASYNC_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => Promise<CommandResult>,
][] = [["await-codex-fallback", handleAwaitCodexFallback]];
