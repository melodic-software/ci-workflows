/**
 * Pure-TS shrinking-ratchet evaluator for org-wide static-analysis tools
 * (`osv-scanner`, `biome`, `ruff`, `knip`, `vulture`, `ast-grep`, `golangci`).
 * Zero filesystem, process, or network imports.
 */

import { CHECK_SEVERITIES, type StageReport } from "#shared/kernel/index.ts";
import { renderStageStepSummary } from "#shared/presentation/index.ts";

import {
  normalizeFindingPath,
  parseAstGrepJsonFindings,
  parseBiomeJsonFindings,
  parseKnipJsonFindings,
  parseOsvJsonFindings,
  parseRuffJsonFindings,
  parseVultureTextFindings,
  STATIC_ANALYSIS_TOOLS,
  type StaticAnalysisFinding,
  type StaticAnalysisTool,
} from "./static-analysis-parsers.ts";
import {
  parseGolangciJsonFindings,
  parseHadolintJsonFindings,
  parseTombiGithubFindings,
  parseTyConciseFindings,
  parseYamllintParsableFindings,
} from "./static-analysis-parsers-extra.ts";

export {
  normalizeFindingPath,
  parseAstGrepJsonFindings,
  parseBiomeJsonFindings,
  parseGolangciJsonFindings,
  parseHadolintJsonFindings,
  parseKnipJsonFindings,
  parseOsvJsonFindings,
  parseRuffJsonFindings,
  parseTombiGithubFindings,
  parseTyConciseFindings,
  parseVultureTextFindings,
  parseYamllintParsableFindings,
  STATIC_ANALYSIS_TOOLS,
  type StaticAnalysisFinding,
  type StaticAnalysisTool,
};

function fileRuleKey(item: StaticAnalysisFinding): string {
  return JSON.stringify([item.file, item.code]);
}

function fileRuleSourceLineKey(item: StaticAnalysisFinding): string {
  return JSON.stringify([item.file, item.code, item.sourceLine]);
}

function countBy(
  findings: readonly StaticAnalysisFinding[],
  keyOf: (item: StaticAnalysisFinding) => string,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of findings) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function findingsWithoutCounterpart(
  findings: readonly StaticAnalysisFinding[],
  others: readonly StaticAnalysisFinding[],
): StaticAnalysisFinding[] {
  const unmatched = countBy(others, fileRuleSourceLineKey);
  return findings.filter((item) => {
    if (item.sourceLine === undefined) return false;
    const key = fileRuleSourceLineKey(item);
    const remaining = unmatched.get(key) ?? 0;
    unmatched.set(key, remaining - 1);
    return remaining <= 0;
  });
}

function relocateMovedFindings(
  baseFindings: readonly StaticAnalysisFinding[],
  findings: readonly StaticAnalysisFinding[],
): readonly StaticAnalysisFinding[] {
  const arrived = findingsWithoutCounterpart(findings, baseFindings);
  const currentFiles = new Map<StaticAnalysisFinding, string>();
  for (const departed of findingsWithoutCounterpart(baseFindings, findings)) {
    const index = arrived.findIndex(
      ({ code, sourceLine }) =>
        code === departed.code && sourceLine === departed.sourceLine,
    );
    const [match] = index === -1 ? [] : arrived.splice(index, 1);
    if (match) currentFiles.set(departed, match.file);
  }
  return baseFindings.map((item) => ({
    ...item,
    file: currentFiles.get(item) ?? item.file,
  }));
}

interface FileRuleRegression {
  readonly file: string;
  readonly code: string;
  readonly baseCount: number;
  readonly headCount: number;
}

function findFileRuleRegressions(
  input: EvaluateStaticAnalysisRatchetInput,
): Map<string, FileRuleRegression> {
  const regressions = new Map<string, FileRuleRegression>();
  if (!Array.isArray(input.baseFindings)) return regressions;
  const changedFiles = Array.isArray(input.changedFiles)
    ? new Set(input.changedFiles.map((p) => normalizeFindingPath(p)))
    : null;
  const headCounts = countBy(input.findings, fileRuleKey);
  const baseCounts = countBy(
    relocateMovedFindings(input.baseFindings, input.findings),
    fileRuleKey,
  );
  for (const item of input.findings) {
    if (changedFiles !== null && !changedFiles.has(item.file)) continue;
    const key = fileRuleKey(item);
    const headCount = headCounts.get(key) ?? 0;
    const baseCount = baseCounts.get(key) ?? 0;
    if (headCount > baseCount) {
      const { file, code } = item;
      regressions.set(key, { file, code, baseCount, headCount });
    }
  }
  return regressions;
}

function exceedsCeiling(
  input: EvaluateStaticAnalysisRatchetInput,
): input is EvaluateStaticAnalysisRatchetInput & {
  readonly maxFindings: number;
} {
  return (
    typeof input.maxFindings === "number" &&
    input.findings.length > input.maxFindings
  );
}

const NOT_A_FIX =
  "Not a fix: an inline ignore, an exclusion in the tool's configuration or automation.json, a higher maxFindings, or advisory mode.";

function explainBlock(
  input: EvaluateStaticAnalysisRatchetInput,
  mode: "auto" | "enforcing",
  regressions: ReadonlyMap<string, FileRuleRegression>,
): readonly string[] {
  if (mode === "enforcing") {
    return Object.freeze([
      "Blocked: enforcing mode allows no finding, old or new.",
      "Fix: correct the cause of every finding marked [error] in this step's log.",
      NOT_A_FIX,
    ]);
  }
  const lines: string[] = [];
  if (regressions.size > 0) {
    lines.push("Blocked: these counts rose against the base branch.");
    for (const { file, code, baseCount, headCount } of regressions.values()) {
      lines.push(
        `  ${file} [${code}]: ${String(baseCount)} before, ${String(headCount)} now`,
      );
    }
    lines.push(
      "Fix: correct findings of that rule in that file until each count is back to its number before. A finding that moved here from another file can count as new: correct it as part of the move.",
    );
  }
  if (exceedsCeiling(input)) {
    lines.push(
      `Blocked: ${String(input.findings.length)} findings in total, and the ceiling (maxFindings) is ${String(input.maxFindings)}, so every one of them is marked [error] in this step's log.`,
      `Fix: correct findings, those this change caused first, until the total is ${String(input.maxFindings)} or less.`,
    );
  }
  lines.push(NOT_A_FIX);
  return Object.freeze(lines);
}

export interface EvaluateStaticAnalysisRatchetInput {
  readonly tool: StaticAnalysisTool;
  readonly findings: readonly StaticAnalysisFinding[];
  readonly baseFindings?: readonly StaticAnalysisFinding[];
  readonly changedFiles?: readonly string[];
  readonly maxFindings?: number;
  readonly mode?: "auto" | "enforcing" | "advisory";
  readonly skippedReason?: string;
}

export interface StaticAnalysisRatchetResult {
  readonly ok: boolean;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly skipped: boolean;
  readonly blockingFindings: readonly (StaticAnalysisFinding & {
    readonly severity: "error";
  })[];
  readonly advisoryFindings: readonly (StaticAnalysisFinding & {
    readonly severity: "warning";
  })[];
  readonly remedy: readonly string[];
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}

function partitionRatchetFindings(
  input: EvaluateStaticAnalysisRatchetInput,
  mode: "auto" | "enforcing" | "advisory",
) {
  const blockingFindings: (StaticAnalysisFinding & {
    readonly severity: "error";
  })[] = [];
  const advisoryFindings: (StaticAnalysisFinding & {
    readonly severity: "warning";
  })[] = [];
  const regressions = findFileRuleRegressions(input);
  const blocksEverything =
    mode === "enforcing" || (mode === "auto" && exceedsCeiling(input));

  for (const item of input.findings) {
    if (
      blocksEverything ||
      (mode === "auto" && regressions.has(fileRuleKey(item)))
    ) {
      blockingFindings.push(
        Object.freeze({ ...item, severity: CHECK_SEVERITIES.ERROR }),
      );
    } else {
      advisoryFindings.push(
        Object.freeze({ ...item, severity: CHECK_SEVERITIES.WARNING }),
      );
    }
  }
  const remedy =
    mode === "advisory" || blockingFindings.length === 0
      ? Object.freeze([])
      : explainBlock(input, mode, regressions);
  return { blockingFindings, advisoryFindings, remedy };
}

/**
 * Evaluate static-analysis findings with fleet-safe shrinking-ratchet semantics.
 */
export function evaluateStaticAnalysisRatchet(
  input: EvaluateStaticAnalysisRatchetInput,
): StaticAnalysisRatchetResult {
  const mode: "auto" | "enforcing" | "advisory" =
    input.mode === "enforcing" || input.mode === "advisory"
      ? input.mode
      : "auto";

  if (input.skippedReason) {
    const report: StageReport = Object.freeze({
      stageId: `static-analysis (${input.tool})`,
      status: "skip" as const,
      summary: input.skippedReason,
      metrics: Object.freeze({ tool: input.tool, mode, findings: 0 }),
    });
    return Object.freeze({
      ok: true,
      mode,
      skipped: true,
      blockingFindings: Object.freeze([]),
      advisoryFindings: Object.freeze([]),
      remedy: Object.freeze([]),
      report,
      summaryMarkdown: renderStageStepSummary(report),
    });
  }

  const { blockingFindings, advisoryFindings, remedy } =
    partitionRatchetFindings(input, mode);
  const ok = blockingFindings.length === 0;
  const ceilingSuffix =
    typeof input.maxFindings === "number"
      ? ` (ceiling ${String(input.maxFindings)})`
      : "";
  const report: StageReport = Object.freeze({
    stageId: `static-analysis (${input.tool})`,
    status: ok ? ("pass" as const) : ("fail" as const),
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
    remedy,
    report,
    summaryMarkdown: renderStageStepSummary({
      ...report,
      detailsBody: remedy.join("\n"),
    }),
  });
}
