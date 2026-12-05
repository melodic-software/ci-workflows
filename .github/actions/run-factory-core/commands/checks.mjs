/**
 * Checks and stage-summary subcommands for `run-factory-core`.
 */

import {
  assertSoundStageReport,
  evaluateChecksOutcome,
  renderStageStepSummary,
} from "../../../../packages/factory-core/src/index.mjs";
import { readPayload } from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleRenderSummary(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const report = assertSoundStageReport(/** @type {any} */ (payload), {
    requireRunProvenErrors: Boolean(payload.requireRunProvenErrors),
  });
  const markdown = renderStageStepSummary(report);
  return {
    outputs: { "result-json": JSON.stringify(report) },
    summaryMarkdown: markdown,
  };
}

/** @param {Record<string, any>} ctx */
function handleEvaluateChecks(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const evaluated = evaluateChecksOutcome({
    configPath:
      typeof payload.configPath === "string" && payload.configPath !== ""
        ? payload.configPath
        : ".factory.json",
    outcomes:
      payload.outcomes &&
      typeof payload.outcomes === "object" &&
      !Array.isArray(payload.outcomes)
        ? /** @type {Record<string, string | undefined>} */ (payload.outcomes)
        : {},
  });
  return {
    outputs: {
      "result-json": JSON.stringify(evaluated),
      outcome: evaluated.outcome,
    },
    summaryMarkdown: evaluated.summaryMarkdown,
  };
}

export const CHECKS_COMMANDS = [
  ["render-summary", handleRenderSummary],
  ["evaluate-checks", handleEvaluateChecks],
];
