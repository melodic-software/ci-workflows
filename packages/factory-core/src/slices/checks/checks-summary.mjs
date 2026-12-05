/**
 * Pure checks orchestration and `$GITHUB_STEP_SUMMARY` summary helpers for `factory-checks.yml`.
 */

import {
  CHECK_SEVERITIES,
  DEFAULT_FACTORY_CONFIG_PATH,
} from "../../shared/constants.mjs";
import { renderStageStepSummary } from "../../shared/step-summary-format.mjs";

/** @typedef {import("../../shared/types.js").StageReport} StageReport */

export const DEFAULT_PARALLEL_CHECK_IDS = Object.freeze([
  "typos",
  "gitleaks",
  "editorconfig",
  "markdown",
  "shellcheck",
  "actionlint",
  "exec-bit",
  "machine-specific-paths",
  "eol-renormalize",
  "comment-hygiene",
  "lychee-offline",
  "check-jsonschema",
  "max-file-lines",
  "factory-ratchets",
  "osv-scanner",
  "biome",
  "ruff",
  "knip",
  "vulture",
]);

/**
 * Evaluate parallel check step outcomes fail-closed and return a `StageReport`.
 * @param {{
 *   readonly configPath?: string;
 *   readonly outcomes: Readonly<Record<string, string | undefined>>;
 * }} params
 */
export function evaluateChecksOutcome({
  configPath = DEFAULT_FACTORY_CONFIG_PATH,
  outcomes,
}) {
  const entries = Object.entries(outcomes);
  /** @type {string[]} */
  const failedChecks = [];
  let passedCount = 0;
  let skippedCount = 0;

  for (const [name, rawOutcome] of entries) {
    const normalized =
      typeof rawOutcome === "string" && rawOutcome.trim() !== ""
        ? rawOutcome.trim().toLowerCase()
        : "not-run";
    if (normalized === "failure" || normalized === "cancelled") {
      failedChecks.push(name);
    } else if (normalized === "success") {
      passedCount += 1;
    } else {
      skippedCount += 1;
    }
  }

  const outcome = failedChecks.length === 0 ? "success" : "failure";
  /** @type {StageReport} */
  const report = Object.freeze({
    stageId: `factory-checks (${configPath})`,
    status: outcome === "success" ? "pass" : "fail",
    summary:
      failedChecks.length === 0
        ? `${passedCount} check(s) passed, ${skippedCount} skipped/not-run`
        : `${failedChecks.length} check(s) failed: ${failedChecks.join(", ")}`,
    metrics: Object.freeze({
      totalChecks: entries.length,
      passedChecks: passedCount,
      failedChecks: failedChecks.length,
      skippedChecks: skippedCount,
    }),
    ...(failedChecks.length > 0
      ? {
          findings: Object.freeze(
            failedChecks.map((name) =>
              Object.freeze({
                severity: CHECK_SEVERITIES.ERROR,
                message: `check '${name}' failed`,
              }),
            ),
          ),
        }
      : {}),
  });

  return Object.freeze({
    outcome,
    failedChecks: Object.freeze(failedChecks),
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
