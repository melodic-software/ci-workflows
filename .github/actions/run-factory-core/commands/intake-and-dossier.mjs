/**
 * Intake, CONWIP replenishment, and findings-buffer subcommands for `run-factory-core`.
 */

import {
  aggregateBufferedFindings,
  evaluateConwipReplenishment,
  parseScopeKnowledgeBase,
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

export const INTAKE_AND_DOSSIER_COMMANDS = [
  ["evaluate-conwip", handleEvaluateConwip],
  ["aggregate-findings", handleAggregateFindings],
];
