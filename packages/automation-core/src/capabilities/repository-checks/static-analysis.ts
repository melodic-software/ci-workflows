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

function countFindingsByFile(
  findings: readonly StaticAnalysisFinding[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of findings) {
    counts.set(item.file, (counts.get(item.file) ?? 0) + 1);
  }
  return counts;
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
  const ceilingExceeded =
    mode === "auto" &&
    typeof input.maxFindings === "number" &&
    input.findings.length > input.maxFindings;
  const changedSet = Array.isArray(input.changedFiles)
    ? new Set(input.changedFiles.map((p) => normalizeFindingPath(p)))
    : null;
  const headByFile = countFindingsByFile(input.findings);
  const baseByFile = Array.isArray(input.baseFindings)
    ? countFindingsByFile(input.baseFindings)
    : null;

  for (const item of input.findings) {
    const fileInScope = changedSet === null || changedSet.has(item.file);
    const fileRegressed =
      mode === "auto" &&
      baseByFile !== null &&
      fileInScope &&
      (headByFile.get(item.file) ?? 0) > (baseByFile.get(item.file) ?? 0);
    if (mode === "enforcing" || ceilingExceeded || fileRegressed) {
      blockingFindings.push(
        Object.freeze({ ...item, severity: CHECK_SEVERITIES.ERROR }),
      );
    } else {
      advisoryFindings.push(
        Object.freeze({ ...item, severity: CHECK_SEVERITIES.WARNING }),
      );
    }
  }
  return { blockingFindings, advisoryFindings };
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
      report,
      summaryMarkdown: renderStageStepSummary(report),
    });
  }

  const { blockingFindings, advisoryFindings } = partitionRatchetFindings(
    input,
    mode,
  );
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
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
