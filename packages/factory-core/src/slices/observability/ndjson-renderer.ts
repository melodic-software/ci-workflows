/**
 * Dual-mode agent/human CLI renderer (`watch-pr` discipline):
 * - Default: schema-versioned NDJSON (`schemaVersion: 1`, monotonic `sequence`, `observedAt`, `terminal`).
 * - `--pretty`: compact human-readable Markdown table.
 */

import type { PrVerdict, StackFrontierVerdict } from "../../shared/types.ts";
import { renderFrontierStepSummary } from "./step-summary-renderer.ts";

/**
 * Format a single PR verdict observation as one NDJSON line.
 */
export function formatVerdictNdjson({
  sequence,
  observedAt,
  verdict,
}: {
  readonly sequence: number;
  readonly observedAt: string;
  readonly verdict: PrVerdict;
}): string {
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
 */
export function renderFrontierOutput({
  stack,
  observedAt,
  pretty = false,
  startSequence = 1,
}: {
  readonly stack: StackFrontierVerdict;
  readonly observedAt: string;
  readonly pretty?: boolean;
  readonly startSequence?: number;
}): string {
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
