/**
 * Dual-mode agent/human CLI renderer (`watch-pr` discipline):
 * - Default: schema-versioned NDJSON (`schemaVersion: 1`, monotonic `sequence`, `observedAt`, `terminal`).
 * - `--pretty`: compact human-readable Markdown table.
 */

import { renderFrontierStepSummary } from "./step-summary-renderer.mjs";

/** @typedef {import("../../shared/types.js").PrVerdict} PrVerdict */
/** @typedef {import("../../shared/types.js").StackFrontierVerdict} StackFrontierVerdict */

/**
 * Format a single PR verdict observation as one NDJSON line.
 * @param {{
 *   readonly sequence: number;
 *   readonly observedAt: string;
 *   readonly verdict: PrVerdict;
 * }} observation
 * @returns {string}
 */
export function formatVerdictNdjson({ sequence, observedAt, verdict }) {
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new RangeError("sequence must be a positive integer");
  }
  const terminal = verdict.status !== "WAITING";
  return `${JSON.stringify({
    schemaVersion: 1,
    sequence,
    observedAt,
    terminal,
    exitCode: verdict.exitCode,
    verdict,
  })}\n`;
}

/**
 * Render a stack frontier either as NDJSON lines or `--pretty` Markdown table.
 * @param {{
 *   readonly stack: StackFrontierVerdict;
 *   readonly observedAt: string;
 *   readonly pretty?: boolean;
 *   readonly startSequence?: number;
 * }} params
 * @returns {string}
 */
export function renderFrontierOutput({
  stack,
  observedAt,
  pretty = false,
  startSequence = 1,
}) {
  if (pretty) {
    return renderFrontierStepSummary(stack);
  }
  return stack.verdicts
    .map((verdict, index) =>
      formatVerdictNdjson({
        sequence: startSequence + index,
        observedAt,
        verdict,
      }),
    )
    .join("");
}
