/**
 * PR merge-risk scoring, verdict reduction, and comment rendering subcommands.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  reducePrPipelineVerdicts,
  renderPrVerdictComment,
  renderStageStepSummary,
  scoreMergeRisk,
  shouldSkipSpecVerify,
} from "../../../../packages/factory-core/src/index.mjs";
import { readPayload } from "./shared.mjs";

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
  return {
    outputs: {
      "result-json": JSON.stringify({
        assessment,
        specVerifySkip: skipDecision,
      }),
      "merge-risk-tier": assessment.tier,
      "merge-risk-score": String(assessment.score),
      "merge-risk-escalated": String(assessment.escalateToLlm),
      "spec-verify-skip": String(skipDecision.skip),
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

/** @param {Record<string, any>} ctx */
function handleReducePrVerdicts(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const partitionSummary =
    payload.partitionSummaryFile &&
    existsSync(String(payload.partitionSummaryFile))
      ? JSON.parse(readFileSync(String(payload.partitionSummaryFile), "utf8"))
      : { shards: [], coverage_mode: "full" };
  const outputsDir = String(payload.structuredOutputsDir ?? "");
  const runAttempt = String(payload.runAttempt ?? "1");
  const shards = Array.isArray(partitionSummary.shards)
    ? partitionSummary.shards
    : [];

  const outputFiles =
    outputsDir && existsSync(outputsDir) ? readdirSync(outputsDir) : [];
  const maxAttempt = Number.parseInt(runAttempt, 10) || Number.MAX_SAFE_INTEGER;
  const legPriority = /** @type {Record<string, number>} */ ({
    fallback: 3,
    subscription: 2,
    "api-key": 1,
  });

  /** @param {string} lane @param {string} id */
  const pickWinningShardLeg = (lane, id) => {
    const escapedLane = lane.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const escapedId = String(id).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(
      `^factory-structured-output-${escapedLane}-s${escapedId}-(fallback|subscription|api-key)-(\\d+)\\.json$`,
      "u",
    );
    const matches = [];
    for (const file of outputFiles) {
      const m = pattern.exec(file);
      if (!m) continue;
      const attempt = Number.parseInt(m[2] ?? "0", 10);
      if (attempt > maxAttempt) continue;
      const leg = m[1] ?? "api-key";
      matches.push({ file, leg, attempt, prio: legPriority[leg] ?? 0 });
    }
    matches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
    for (const match of matches) {
      try {
        return {
          leg: match.leg,
          data: JSON.parse(
            readFileSync(path.join(outputsDir, match.file), "utf8"),
          ),
        };
      } catch {}
    }
    return null;
  };

  /** @type {Record<string, { leg: string; data: any } | null>} */
  const codeVerdictsByShard = {};
  /** @type {Record<string, { leg: string; data: any } | null>} */
  const securityVerdictsByShard = {};
  for (const s of shards) {
    codeVerdictsByShard[s.shardId] = pickWinningShardLeg("code-review", s.id);
    securityVerdictsByShard[s.shardId] = pickWinningShardLeg(
      "security-review",
      s.id,
    );
  }

  let specArtifactData = null;
  const specLegPriority = /** @type {Record<string, number>} */ ({
    "spec-verify-fallback": 3,
    "spec-verify-subscription": 2,
    "spec-verify": 1,
  });
  const specMatches = [];
  for (const file of outputFiles) {
    const m =
      /^factory-structured-output-spec-verify-(spec-verify-fallback|spec-verify-subscription|spec-verify)-(\d+)\.json$/u.exec(
        file,
      );
    if (!m) continue;
    const attempt = Number.parseInt(m[2] ?? "0", 10);
    if (attempt > maxAttempt) continue;
    const specLeg = m[1] ?? "spec-verify";
    specMatches.push({
      file,
      attempt,
      prio: specLegPriority[specLeg] ?? 0,
    });
  }
  specMatches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
  for (const match of specMatches) {
    try {
      specArtifactData = JSON.parse(
        readFileSync(path.join(outputsDir, match.file), "utf8"),
      );
      break;
    } catch {
      specArtifactData = null;
    }
  }

  const reduced = reducePrPipelineVerdicts({
    headSha: String(payload.headSha ?? ""),
    ctxResult: String(payload.ctxResult ?? ""),
    stage: String(payload.stage ?? "all"),
    runCodeReview: Boolean(payload.runCodeReview),
    runSecurityReview: Boolean(payload.runSecurityReview),
    runSpecVerify: Boolean(payload.runSpecVerify),
    specEnabled: Boolean(payload.specEnabled),
    specSkip: Boolean(payload.specSkip),
    shards,
    expectedCoverageMode: partitionSummary.coverage_mode || "full",
    codeVerdictsByShard,
    securityVerdictsByShard,
    specResult: String(payload.specResult ?? "skipped"),
    specArtifactData,
    dependabotTier: String(payload.dependabotTier ?? "not-dependabot"),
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
