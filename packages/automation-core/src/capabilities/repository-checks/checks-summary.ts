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
  "max-file-lines",
  "policy-ratchets",
  "osv-scanner",
  "biome",
  "ruff",
  "golangci",
  "knip",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
  "gdscript",
  "sqruff",
  "jq",
  "gltf",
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

const NOT_JUDGED = "not-judged";
const FAILING_OUTCOMES: readonly string[] = ["failure", "cancelled", NOT_JUDGED];

const normalizeOutcome = (outcome: string | undefined) =>
  (typeof outcome === "string" && outcome.trim().toLowerCase()) || "not-run";

function describeFailures(
  judgedChecks: readonly string[],
  stoppedChecks: readonly string[],
): string {
  const sentences: string[] = [];
  if (judgedChecks.length > 0) {
    sentences.push(
      `Failed: ${judgedChecks.join(", ")}. Open the step of each check named here and fix what its error names: the lines it reports, or the cause that stopped it. Not a fix: switching the check off, raising its limit, or adding an exclusion or suppression.`,
    );
  }
  if (stoppedChecks.length > 0) {
    sentences.push(
      `Stopped before judging any code: ${stoppedChecks.join(", ")}. Open the step of each check named here and correct the cause that its error names. After a failed download or an internal error of the runner, re-run the failed jobs. Not a fix: switching the check off.`,
    );
  }
  return sentences.join(" ");
}

export function evaluateChecksOutcome({
  configPath = DEFAULT_CONFIG_PATH,
  outcomes,
}: EvaluateChecksOutcomeParams): ChecksOutcomeResult {
  const entries = Object.entries(outcomes).map(
    ([name, outcome]) => [name, normalizeOutcome(outcome)] as const,
  );
  const namesWith = (wanted: readonly string[]) =>
    entries.filter(([, outcome]) => wanted.includes(outcome)).map(([name]) => name);
  const failedChecks = namesWith(FAILING_OUTCOMES);
  const stoppedChecks = namesWith([NOT_JUDGED]);
  const judgedChecks = failedChecks.filter((name) => !stoppedChecks.includes(name));
  const passedCount = namesWith(["success"]).length;
  const skippedCount = entries.length - failedChecks.length - passedCount;

  const outcome: "success" | "failure" = failedChecks.length === 0 ? "success" : "failure";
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
                message: stoppedChecks.includes(name)
                  ? `check '${name}' stopped before it judged any code`
                  : `check '${name}' failed`,
              }),
            ),
          ),
        }
      : {}),
  });

  return Object.freeze({
    outcome,
    failedChecks: Object.freeze(failedChecks),
    failureMessage: describeFailures(judgedChecks, stoppedChecks),
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
