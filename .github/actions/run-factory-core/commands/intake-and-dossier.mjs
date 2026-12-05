/**
 * Intake, CONWIP replenishment, and findings-buffer subcommands for `run-factory-core`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  aggregateBufferedFindings,
  evaluateConwipReplenishment,
  evaluateIntakeDeduplication,
  parseScopeKnowledgeBase,
  renderIntakeTriageComment,
  renderStageStepSummary,
} from "../../../../packages/factory-core/src/index.mjs";
import { readPayload } from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleEvaluateConwip(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const plan = evaluateConwipReplenishment(/** @type {any} */ (payload));
  return {
    outputs: {
      "result-json": JSON.stringify(plan),
      "conwip-state": plan.state,
      "conwip-should-replenish": String(plan.shouldReplenish),
      "conwip-target-batch": String(plan.targetBatchSize),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "conwip-replenishment",
      status: plan.enabled ? "pass" : "skip",
      summary: !plan.enabled
        ? "CONWIP auto-replenishment gated off until Wave 3.0 T25 gate"
        : plan.shouldReplenish
          ? `Ready queue (${plan.readyCount}) below low-water (${plan.lowWater}); target batch ${plan.targetBatchSize}`
          : `Ready queue (${plan.readyCount}) within band (${plan.state})`,
      metrics: {
        enabled: plan.enabled,
        readyCount: plan.readyCount,
        lowWater: plan.lowWater,
        highWater: plan.highWater,
        targetBatchSize: plan.targetBatchSize,
      },
    }),
  };
}

/** @param {Record<string, any>} ctx */
function handleAggregateFindings(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const scopeFiles =
    payload.scopeFiles && typeof payload.scopeFiles === "object"
      ? /** @type {Record<string, string>} */ (payload.scopeFiles)
      : {};
  const scopeMemoryPaths = Array.isArray(payload.scopeMemoryPaths)
    ? payload.scopeMemoryPaths.filter((p) => typeof p === "string")
    : undefined;
  const scopeEntries = parseScopeKnowledgeBase(scopeFiles, scopeMemoryPaths);
  const result = aggregateBufferedFindings({
    findings: /** @type {any} */ (payload.findings ?? []),
    ...(typeof payload.threshold === "number"
      ? { threshold: payload.threshold }
      : {}),
    scopeEntries,
  });
  return {
    outputs: {
      "result-json": JSON.stringify(result),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "findings-buffer",
      status: "pass",
      summary: `Aggregated ${result.totalInputCount} finding(s) into ${result.proposals.length} root-cause proposal(s) (${result.suppressedOutOfScopeIds.length} suppressed via scope KB)`,
      metrics: {
        totalFindings: result.totalInputCount,
        rootCauseProposals: result.proposals.length,
        bufferedGroups: result.bufferedGroups.length,
        suppressedOutOfScope: result.suppressedOutOfScopeIds.length,
      },
    }),
  };
}

/** @param {Record<string, any>} ctx */
function handleEvaluateIntakeDedup(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const decision = evaluateIntakeDeduplication({
    title: String(payload.title ?? ""),
    body: String(payload.body ?? ""),
    labels: Array.isArray(payload.labels)
      ? payload.labels.map((l) => String(l ?? ""))
      : [],
    comments: Array.isArray(payload.comments) ? payload.comments : [],
    ...(Array.isArray(payload.trustedBots)
      ? { trustedBots: payload.trustedBots.map((b) => String(b ?? "")) }
      : {}),
    ...(typeof payload.nowMs === "number" ? { nowMs: payload.nowMs } : {}),
    ...(typeof payload.dedupWindowMs === "number"
      ? { dedupWindowMs: payload.dedupWindowMs }
      : {}),
  });
  return {
    outputs: {
      "result-json": JSON.stringify(decision),
      "already-triaged": String(decision.alreadyTriaged),
      "body-sha256": decision.bodySha256,
      "existing-comment-id":
        decision.existingCommentId !== null
          ? String(decision.existingCommentId)
          : "",
      "dedup-reason": decision.reason,
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
function handleRenderIntakeComment(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const body = renderIntakeTriageComment({
    issueType: String(payload.issueType ?? "unknown"),
    labelsApplied: Array.isArray(payload.labelsApplied)
      ? payload.labelsApplied.map((l) => String(l ?? ""))
      : [],
    needsHuman: Boolean(payload.needsHuman),
    conwipEligible: Boolean(payload.conwipEligible),
    summary: String(payload.summary ?? "triage completed"),
    bodySha256: String(payload.bodySha256 ?? ""),
    ...(typeof payload.escalationReason === "string"
      ? { escalationReason: payload.escalationReason }
      : {}),
    ...(typeof payload.duplicateOf === "number"
      ? { duplicateOf: payload.duplicateOf }
      : {}),
    ...(typeof payload.detailComment === "string"
      ? { detailComment: payload.detailComment }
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

export const INTAKE_AND_DOSSIER_COMMANDS = [
  ["evaluate-conwip", handleEvaluateConwip],
  ["aggregate-findings", handleAggregateFindings],
  ["evaluate-intake-dedup", handleEvaluateIntakeDedup],
  ["render-intake-comment", handleRenderIntakeComment],
];
