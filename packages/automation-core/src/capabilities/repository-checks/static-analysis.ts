import {
  CHECK_SEVERITIES,
  type StageReport,
  type StaticAnalysisTool,
} from "#shared/kernel/index.ts";
import { renderStageStepSummary } from "#shared/presentation/index.ts";

import { normalizeFindingPath, type StaticAnalysisFinding } from "./static-analysis-parsers.ts";

export {
  parseAstGrepJsonFindings,
  parseBiomeJsonFindings,
  parseKnipJsonFindings,
  parseOsvJsonFindings,
  parseRuffJsonFindings,
} from "./static-analysis-parsers.ts";
export {
  parseGolangciJsonFindings,
  parseHadolintJsonFindings,
  parseTombiGithubFindings,
  parseTyConciseFindings,
  parseYamllintParsableFindings,
} from "./static-analysis-parsers-extra.ts";
export { normalizeFindingPath, type StaticAnalysisFinding };

function locationOf({ file, line }: StaticAnalysisFinding): string {
  return line ? `${file}:${String(line)}` : file;
}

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

function highestMeasureFirst(a: StaticAnalysisFinding, b: StaticAnalysisFinding): number {
  return (b.measure?.value ?? 0) - (a.measure?.value ?? 0);
}

function relocateMovedFindings(
  baseFindings: readonly StaticAnalysisFinding[],
  findings: readonly StaticAnalysisFinding[],
): readonly StaticAnalysisFinding[] {
  const arrived = findingsWithoutCounterpart(findings, baseFindings).sort(highestMeasureFirst);
  const departures = findingsWithoutCounterpart(baseFindings, findings).sort(highestMeasureFirst);
  const currentFiles = new Map<StaticAnalysisFinding, string>();
  for (const departed of departures) {
    const index = arrived.findIndex(
      ({ code, sourceLine }) => code === departed.code && sourceLine === departed.sourceLine,
    );
    const [match] = index === -1 ? [] : arrived.splice(index, 1);
    if (match) currentFiles.set(departed, match.file);
  }
  return baseFindings.map((item) => ({ ...item, file: currentFiles.get(item) ?? item.file }));
}

type MeasuredFinding = StaticAnalysisFinding & Required<Pick<StaticAnalysisFinding, "measure">>;

function isMeasured(item: StaticAnalysisFinding): item is MeasuredFinding {
  return item.measure !== undefined;
}

interface MeasureRise {
  readonly before: MeasuredFinding;
  readonly now: MeasuredFinding;
}

function findingsWithUnmatchedSubject(
  findings: readonly MeasuredFinding[],
  others: readonly MeasuredFinding[],
): readonly MeasuredFinding[] {
  const known = new Set(others.map(({ measure }) => measure.subject));
  return findings.filter(({ measure }) => !known.has(measure.subject));
}

function pairMeasures(
  baseFindings: readonly MeasuredFinding[],
  findings: readonly MeasuredFinding[],
): readonly MeasureRise[] {
  const departedSubjects = findingsWithUnmatchedSubject(baseFindings, findings);
  const arrivedSubjects = findingsWithUnmatchedSubject(findings, baseFindings);
  const subjectChangedHands = (before: MeasuredFinding, now: MeasuredFinding) =>
    now.measure.value > before.measure.value &&
    departedSubjects.some(({ measure }) => measure.value === now.measure.value) &&
    arrivedSubjects.some(({ measure }) => measure.value === before.measure.value);
  const unpaired = baseFindings.toSorted(highestMeasureFirst);
  const take = (matches: (item: MeasuredFinding) => boolean) => {
    const index = unpaired.findIndex(matches);
    return index === -1 ? undefined : unpaired.splice(index, 1)[0];
  };
  return findings
    .toSorted(highestMeasureFirst)
    .map((now) => ({
      now,
      sameSubject: take(
        (before) =>
          before.measure.subject === now.measure.subject && !subjectChangedHands(before, now),
      ),
    }))
    .flatMap(({ now, sameSubject }) => {
      const before = sameSubject ?? take(() => true);
      return before === undefined ? [] : [{ before, now }];
    });
}

interface FileRuleRegression {
  readonly file: string;
  readonly code: string;
  readonly baseCount: number;
  readonly headCount: number;
}

interface Regressions {
  readonly counts: ReadonlyMap<string, FileRuleRegression>;
  readonly measures: ReadonlyMap<StaticAnalysisFinding, MeasureRise>;
}

function findRegressions(input: EvaluateStaticAnalysisRatchetInput): Regressions {
  const counts = new Map<string, FileRuleRegression>();
  const measures = new Map<StaticAnalysisFinding, MeasureRise>();
  if (!Array.isArray(input.baseFindings)) return { counts, measures };
  const changedFiles = Array.isArray(input.changedFiles)
    ? new Set(input.changedFiles.map((p) => normalizeFindingPath(p)))
    : null;
  const comparedFindings = input.findings.filter(
    (item) =>
      (changedFiles === null || changedFiles.has(item.file)) &&
      !input.reportOnly?.(item) &&
      (input.mode !== "enforcing" || input.heldToBase?.(item)),
  );
  const baseFindings = relocateMovedFindings(input.baseFindings, input.findings);
  const headCounts = countBy(input.findings, fileRuleKey);
  const baseCounts = countBy(baseFindings, fileRuleKey);
  for (const item of comparedFindings) {
    const key = fileRuleKey(item);
    const headCount = headCounts.get(key) ?? 0;
    const baseCount = baseCounts.get(key) ?? 0;
    if (headCount > baseCount) {
      const { file, code } = item;
      counts.set(key, { file, code, baseCount, headCount });
    }
  }
  const baseMeasures = Map.groupBy(baseFindings.filter(isMeasured), fileRuleKey);
  const headMeasures = Map.groupBy(comparedFindings.filter(isMeasured), fileRuleKey);
  for (const [key, measured] of headMeasures) {
    for (const pair of pairMeasures(baseMeasures.get(key) ?? [], measured)) {
      if (pair.now.measure.value > pair.before.measure.value) measures.set(pair.now, pair);
    }
  }
  return { counts, measures };
}

function usesToolMode(
  { heldToBase, reportOnly }: EvaluateStaticAnalysisRatchetInput,
  item: StaticAnalysisFinding,
): boolean {
  return !heldToBase?.(item) && !reportOnly?.(item);
}

function countTowardCeiling(input: EvaluateStaticAnalysisRatchetInput): number {
  return input.findings.filter((item) => usesToolMode(input, item)).length;
}

function exceedsCeiling(
  input: EvaluateStaticAnalysisRatchetInput,
): input is EvaluateStaticAnalysisRatchetInput & { readonly maxFindings: number } {
  return typeof input.maxFindings === "number" && countTowardCeiling(input) > input.maxFindings;
}

const NOT_A_FIX =
  "Not a fix: an inline ignore, an exclusion in the tool's configuration or automation.json, a higher maxFindings, or advisory mode.";

function explainUnreadable(
  tool: StaticAnalysisTool,
  unreadable: readonly StaticAnalysisFinding[],
): readonly string[] {
  if (unreadable.length === 0) return [];
  return [
    `Blocked: this change edits files that ${tool} could not read completely, so it can miss mistakes in them, and an old finding does not excuse that.`,
    ...unreadable.map((item) => `  ${locationOf(item)} [${item.code}]`),
    "Fix: do what these findings say in this step's log, so that the tool can read each file.",
    "Not a fix: an inline ignore, a higher maxFindings, or advisory mode.",
  ];
}

function explainComparison(
  input: EvaluateStaticAnalysisRatchetInput,
  mode: "auto" | "enforcing",
  { counts, measures }: Regressions,
): readonly string[] {
  const lines: string[] = [];
  if (mode === "enforcing" && input.findings.some((item) => usesToolMode(input, item))) {
    lines.push(
      "Blocked: enforcing mode allows no finding, old or new.",
      "Fix: correct the cause of every finding marked [error] in this step's log.",
    );
  }
  if (counts.size > 0) {
    lines.push("Blocked: these counts rose against the base branch.");
    for (const { file, code, baseCount, headCount } of counts.values()) {
      lines.push(`  ${file} [${code}]: ${String(baseCount)} before, ${String(headCount)} now`);
    }
    lines.push(
      "Fix: correct findings of that rule in that file until each count is back to its number before. A finding that moved here from another file can count as new: correct it as part of the move.",
    );
  }
  if (measures.size > 0) {
    lines.push("Blocked: these measured values rose against the base branch.");
    for (const { before, now } of measures.values()) {
      lines.push(
        `  ${locationOf(now)} [${now.code}]: ${before.measure.subject} was ${String(before.measure.value)} before, ${now.measure.subject} is ${String(now.measure.value)} now`,
      );
    }
    lines.push(
      "Fix: simplify that code until each value now is no higher than its value before, for example by moving a self-contained part into a function of its own.",
    );
  }
  if (mode === "auto" && exceedsCeiling(input)) {
    lines.push(
      `Blocked: ${String(countTowardCeiling(input))} findings in total, and the ceiling (maxFindings) is ${String(input.maxFindings)}, so every one of them is marked [error] in this step's log.`,
      `Fix: correct findings, those this change caused first, until the total is ${String(input.maxFindings)} or less.`,
    );
  }
  return lines.length === 0 ? [] : [...lines, NOT_A_FIX];
}

function explainBlock(
  input: EvaluateStaticAnalysisRatchetInput,
  mode: "auto" | "enforcing",
  { counts, measures }: Regressions,
): readonly string[] {
  const unreadable = input.findings.filter(
    (item) => input.isUnreadable?.(item) && counts.has(fileRuleKey(item)),
  );
  const unreadableKeys = new Set(unreadable.map(fileRuleKey));
  const risen = new Map([...counts].filter(([key]) => !unreadableKeys.has(key)));
  return Object.freeze([
    ...explainUnreadable(input.tool, unreadable),
    ...explainComparison(input, mode, { counts: risen, measures }),
  ]);
}

export interface EvaluateStaticAnalysisRatchetInput {
  readonly tool: StaticAnalysisTool;
  readonly findings: readonly StaticAnalysisFinding[];
  readonly baseFindings?: readonly StaticAnalysisFinding[];
  readonly changedFiles?: readonly string[];
  readonly maxFindings?: number;
  readonly mode?: "auto" | "enforcing" | "advisory";
  readonly heldToBase?: (item: StaticAnalysisFinding) => boolean;
  readonly reportOnly?: (item: StaticAnalysisFinding) => boolean;
  readonly isUnreadable?: (item: StaticAnalysisFinding) => boolean;
  readonly skippedReason?: string;
}

export interface StaticAnalysisRatchetResult {
  readonly ok: boolean;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly skipped: boolean;
  readonly blockingFindings: readonly (StaticAnalysisFinding & { readonly severity: "error" })[];
  readonly advisoryFindings: readonly (StaticAnalysisFinding & { readonly severity: "warning" })[];
  readonly remedy: readonly string[];
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}

function partitionRatchetFindings(
  input: EvaluateStaticAnalysisRatchetInput,
  mode: "auto" | "enforcing" | "advisory",
) {
  const blockingFindings: (StaticAnalysisFinding & { readonly severity: "error" })[] = [];
  const advisoryFindings: (StaticAnalysisFinding & { readonly severity: "warning" })[] = [];
  const regressions = findRegressions(input);
  const isOverCeiling = mode === "auto" && exceedsCeiling(input);
  const blocksUncompared = (item: StaticAnalysisFinding) =>
    (isOverCeiling || mode === "enforcing") && usesToolMode(input, item);

  for (const item of input.findings) {
    const hasRegressed =
      regressions.counts.has(fileRuleKey(item)) || regressions.measures.has(item);
    if (blocksUncompared(item) || (mode !== "advisory" && hasRegressed)) {
      blockingFindings.push(Object.freeze({ ...item, severity: CHECK_SEVERITIES.ERROR }));
    } else {
      advisoryFindings.push(Object.freeze({ ...item, severity: CHECK_SEVERITIES.WARNING }));
    }
  }
  const remedy =
    mode === "advisory" || blockingFindings.length === 0
      ? Object.freeze([])
      : explainBlock(input, mode, regressions);
  return { blockingFindings, advisoryFindings, remedy };
}

export function evaluateStaticAnalysisRatchet(
  input: EvaluateStaticAnalysisRatchetInput,
): StaticAnalysisRatchetResult {
  const mode: "auto" | "enforcing" | "advisory" =
    input.mode === "enforcing" || input.mode === "advisory" ? input.mode : "auto";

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

  const { blockingFindings, advisoryFindings, remedy } = partitionRatchetFindings(input, mode);
  const ok = blockingFindings.length === 0;
  const reportedFindings = blockingFindings.slice(0, 50);
  const ceilingSuffix =
    typeof input.maxFindings === "number" ? ` (ceiling ${String(input.maxFindings)})` : "";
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
      ...(typeof input.maxFindings === "number" ? { maxFindings: input.maxFindings } : {}),
    }),
    ...(blockingFindings.length > 0
      ? {
          findings: Object.freeze(
            reportedFindings.map((f) =>
              Object.freeze({
                severity: CHECK_SEVERITIES.ERROR,
                message: `${locationOf(f)}: [${f.code}] ${f.message}`,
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
    summaryMarkdown: renderStageStepSummary({ ...report, detailsBody: remedy.join("\n") }),
  });
}
