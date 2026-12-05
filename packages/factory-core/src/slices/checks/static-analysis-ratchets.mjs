/**
 * Pure-JS shrinking-ratchet evaluator for org-wide static-analysis tools
 * (`osv-scanner`, `biome`, `ruff`, `knip`, `vulture`).
 * Zero filesystem, process, or network imports.
 */

import { CHECK_SEVERITIES } from "../../shared/constants.mjs";
import { renderStageStepSummary } from "../../shared/step-summary-format.mjs";
import {
  normalizeFindingPath,
  parseBiomeJsonFindings,
  parseKnipJsonFindings,
  parseOsvJsonFindings,
  parseRuffJsonFindings,
  parseVultureTextFindings,
  STATIC_ANALYSIS_TOOLS,
} from "./static-analysis-parsers.mjs";

export {
  normalizeFindingPath,
  parseBiomeJsonFindings,
  parseKnipJsonFindings,
  parseOsvJsonFindings,
  parseRuffJsonFindings,
  parseVultureTextFindings,
  STATIC_ANALYSIS_TOOLS,
};

/** @typedef {import("../../shared/types.js").StageReport} StageReport */
/** @typedef {import("./static-analysis-parsers.mjs").StaticAnalysisFinding} StaticAnalysisFinding */
/** @typedef {import("./static-analysis-parsers.mjs").StaticAnalysisTool} StaticAnalysisTool */

/**
 * Count findings per normalized file path.
 * @param {readonly StaticAnalysisFinding[]} findings
 * @returns {Map<string, number>}
 */
function countFindingsByFile(findings) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const item of findings) {
    counts.set(item.file, (counts.get(item.file) ?? 0) + 1);
  }
  return counts;
}

/**
 * Evaluate static-analysis findings with fleet-safe shrinking-ratchet semantics:
 * - `skippedReason`: returns `ok: true` with `status: "skip"` (auto-deactivated when repo lacks matching files).
 * - `mode: "enforcing"`: any finding blocks.
 * - `mode: "advisory"`: findings never block.
 * - `mode: "auto"`:
 *   - Blocks if a recorded ceiling (`maxFindings`) is exceeded.
 *   - Blocks if any file in `baseFindings` comparison grew (`headCount > baseCount`), scoped to
 *     `changedFiles` when provided.
 *   - Unchanged/shrinking legacy findings remain advisory so fleet rollout never breaks un-baselined repos.
 * @param {{
 *   readonly tool: StaticAnalysisTool;
 *   readonly findings: readonly StaticAnalysisFinding[];
 *   readonly baseFindings?: readonly StaticAnalysisFinding[];
 *   readonly changedFiles?: readonly string[];
 *   readonly maxFindings?: number;
 *   readonly mode?: "auto" | "enforcing" | "advisory";
 *   readonly skippedReason?: string;
 * }} input
 */
export function evaluateStaticAnalysisRatchet(input) {
  const mode =
    input.mode === "enforcing" || input.mode === "advisory"
      ? input.mode
      : "auto";

  if (input.skippedReason) {
    /** @type {StageReport} */
    const report = Object.freeze({
      stageId: `static-analysis (${input.tool})`,
      status: "skip",
      summary: input.skippedReason,
      metrics: Object.freeze({ tool: input.tool, mode, findings: 0 }),
    });
    return Object.freeze({
      ok: true,
      mode,
      skipped: true,
      blockingFindings: Object.freeze([]),
      advisoryFindings: Object.freeze([]),
      report,
      summaryMarkdown: renderStageStepSummary(report),
    });
  }

  /** @type {(StaticAnalysisFinding & { readonly severity: "error" })[]} */
  const blockingFindings = [];
  /** @type {(StaticAnalysisFinding & { readonly severity: "warning" })[]} */
  const advisoryFindings = [];

  const ceilingExceeded =
    mode === "auto" &&
    typeof input.maxFindings === "number" &&
    input.findings.length > input.maxFindings;
  const hasBase = Array.isArray(input.baseFindings);
  const changedSet = Array.isArray(input.changedFiles)
    ? new Set(input.changedFiles.map((p) => normalizeFindingPath(p)))
    : null;
  const headByFile = countFindingsByFile(input.findings);
  const baseByFile = hasBase
    ? countFindingsByFile(input.baseFindings ?? [])
    : null;

  for (const item of input.findings) {
    const fileInScope = changedSet === null || changedSet.has(item.file);
    const fileRegressed =
      mode === "auto" &&
      baseByFile !== null &&
      fileInScope &&
      (headByFile.get(item.file) ?? 0) > (baseByFile.get(item.file) ?? 0);
    const isBlocking = mode === "enforcing" || ceilingExceeded || fileRegressed;
    if (isBlocking) {
      blockingFindings.push(
        Object.freeze({ ...item, severity: CHECK_SEVERITIES.ERROR }),
      );
    } else {
      advisoryFindings.push(
        Object.freeze({ ...item, severity: CHECK_SEVERITIES.WARNING }),
      );
    }
  }

  const ok = blockingFindings.length === 0;
  const ceilingSuffix =
    typeof input.maxFindings === "number"
      ? ` (ceiling ${String(input.maxFindings)})`
      : "";
  /** @type {StageReport} */
  const report = Object.freeze({
    stageId: `static-analysis (${input.tool})`,
    status: ok ? "pass" : "fail",
    summary: ok
      ? `0 blocking finding(s), ${String(advisoryFindings.length)} advisory warning(s)${ceilingSuffix}`
      : `${String(blockingFindings.length)} blocking finding(s)${ceilingSuffix}`,
    metrics: Object.freeze({
      tool: input.tool,
      mode,
      totalFindings: input.findings.length,
      blockingFindings: blockingFindings.length,
      advisoryFindings: advisoryFindings.length,
      ...(typeof input.maxFindings === "number"
        ? { maxFindings: input.maxFindings }
        : {}),
    }),
    ...(blockingFindings.length > 0
      ? {
          findings: Object.freeze(
            blockingFindings.slice(0, 50).map((f) =>
              Object.freeze({
                severity: CHECK_SEVERITIES.ERROR,
                message: `${f.file}${f.line ? `:${String(f.line)}` : ""}: [${f.code}] ${f.message}`,
              }),
            ),
          ),
        }
      : {}),
  });

  return Object.freeze({
    ok,
    mode,
    skipped: false,
    blockingFindings: Object.freeze(blockingFindings),
    advisoryFindings: Object.freeze(advisoryFindings),
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
