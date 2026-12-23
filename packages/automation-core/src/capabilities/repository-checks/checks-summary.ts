/**
 * Pure checks orchestration and `$GITHUB_STEP_SUMMARY` summary helpers for `run-checks`.
 * Zero filesystem, process, or network imports.
 */

import { DEFAULT_CONFIG_PATH } from "#shared/configuration/index.ts";
import { CHECK_SEVERITIES, type StageReport } from "#shared/kernel/index.ts";
import { renderStageStepSummary } from "#shared/presentation/index.ts";

export const DEFAULT_PARALLEL_CHECK_IDS: readonly string[] = Object.freeze([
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
  "policy-ratchets",
  "osv-scanner",
  "biome",
  "ruff",
  "golangci",
  "knip",
  "vulture",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
  "tsc",
  "pyright",
  "shfmt",
  "psscriptanalyzer",
  "dotnet-format",
]);

export interface EvaluateChecksOutcomeParams {
  readonly configPath?: string;
  readonly outcomes: Readonly<Record<string, string | undefined>>;
}

export interface ChecksOutcomeResult {
  readonly outcome: "success" | "failure";
  readonly failedChecks: readonly string[];
  readonly failureMessage: string;
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}

/**
 * Evaluate parallel check step outcomes fail-closed and return a `StageReport`.
 */
export function evaluateChecksOutcome({
  configPath = DEFAULT_CONFIG_PATH,
  outcomes,
}: EvaluateChecksOutcomeParams): ChecksOutcomeResult {
  const entries = Object.entries(outcomes);
  const failedChecks: string[] = [];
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

  const outcome: "success" | "failure" =
    failedChecks.length === 0 ? "success" : "failure";
  const report: StageReport = Object.freeze({
    stageId: `repository-checks (${configPath})`,
    status: outcome === "success" ? ("pass" as const) : ("fail" as const),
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
    failureMessage:
      failedChecks.length === 0
        ? ""
        : `Failed: ${failedChecks.join(", ")}. Open the step of each check named here and fix the lines it reports. Not a fix: switching the check off, raising its limit, or adding an exclusion or suppression.`,
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
