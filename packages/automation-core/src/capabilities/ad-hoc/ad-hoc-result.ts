import { parsePrRisk, stripBiDiControlChars } from "#shared/presentation/index.ts";
import { harnessProblemTexts } from "#shared/telemetry/index.ts";

import { type AdHocCapability, type AdHocMode, isAdHocPrMode } from "./ad-hoc-context.ts";
import { type AdHocGaps, NO_GAPS } from "./ad-hoc-gaps.ts";
import {
  AD_HOC_RESULT_SCHEMA_VERSION,
  type AdHocOutcome,
  type AdHocPushStatus,
  type EvaluateAdHocResultInput,
  resolveOutcomeAndPublish,
} from "./ad-hoc-outcome.ts";
import type {
  AdHocCheck,
  AdHocFinding,
  AdHocStructuredOutput,
  BenchmarkGateEvaluation,
  PerfBenchmarkMetrics,
} from "./ad-hoc-output.ts";
import { shortenText } from "./ad-hoc-prose.ts";
import { renderAdHocReportMarkdown } from "./ad-hoc-report.ts";

export type {
  AdHocCheck,
  AdHocFinding,
  AdHocOutcome,
  AdHocPushStatus,
  AdHocStructuredOutput,
  BenchmarkGateEvaluation,
  EvaluateAdHocResultInput,
  PerfBenchmarkMetrics,
};

export const PERF_HILL_CLIMB_MIN_IMPROVEMENT_PCT = 10;
export const PERF_HILL_CLIMB_MIN_SIGMA = 3;
export const PERF_HILL_CLIMB_MIN_SAMPLES = 5;
const IMPROVEMENT_PCT_TOLERANCE = 0.5;
const MAX_HARNESS_PROBLEMS = 10;
const MAX_PROBLEM_CHARS = 300;
const SHORTENED = " (shortened)";
const VALID_STATUSES = new Set(["changes-proposed", "clean", "findings-reported", "skipped"]);
const VALID_SEVERITIES = new Set(["high", "medium", "low", "info"]);
const VALID_CHECK_RESULTS = new Set(["passed", "failed", "not-run"]);

const NO_BENCHMARK_GATE: BenchmarkGateEvaluation = Object.freeze({
  required: false,
  passed: true,
  computedImprovementPct: null,
  reason: "",
});

export interface AdHocResultJson extends Omit<AdHocEvaluation, "resultJson" | "reportMarkdown"> {
  readonly schemaVersion: typeof AD_HOC_RESULT_SCHEMA_VERSION;
  readonly capability: string;
  readonly mode: string;
  readonly hold: boolean;
}

export interface AdHocEvaluation {
  readonly outcome: AdHocOutcome;
  readonly shouldPublishPr: boolean;
  readonly isDraftPr: boolean;
  readonly applyHoldLabel: boolean;
  readonly publishBlockedReason: string;
  readonly publishNextStep: string;
  readonly gaps: AdHocGaps;
  readonly benchmarkGate: BenchmarkGateEvaluation;
  readonly harnessProblems: readonly string[];
  readonly output: AdHocStructuredOutput | null;
  readonly resultJson: AdHocResultJson;
  readonly reportMarkdown: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readLine(value: unknown): string {
  return typeof value === "string" ? stripBiDiControlChars(value).replace(/\s+/gu, " ").trim() : "";
}

function readLines(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.map(readLine).filter((line) => line !== "") : [];
}

function readNumber(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

export function extractHarnessProblems(rawOutput: unknown): readonly string[] {
  if (!isPlainRecord(rawOutput)) return [];
  const candidates = [rawOutput.harness_problems, rawOutput.harnessProblems].flatMap(
    harnessProblemTexts,
  );
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const item of candidates) {
    const cleaned = shortenText(readLine(item), MAX_PROBLEM_CHARS, SHORTENED);
    if (cleaned === "" || seen.has(cleaned)) continue;
    seen.add(cleaned);
    problems.push(cleaned);
    if (problems.length >= MAX_HARNESS_PROBLEMS) break;
  }
  return problems;
}

function failGate(
  reason: string,
  computedImprovementPct: number | null = null,
): BenchmarkGateEvaluation {
  return { required: true, passed: false, computedImprovementPct, reason };
}

function evaluateBenchmarkNumbers(bench: PerfBenchmarkMetrics): BenchmarkGateEvaluation {
  if (bench.command.trim() === "") {
    return failGate("perf-hill-climb benchmark.command must be non-empty");
  }
  if (!Number.isInteger(bench.samples) || bench.samples < PERF_HILL_CLIMB_MIN_SAMPLES) {
    return failGate(
      `perf-hill-climb requires >=${PERF_HILL_CLIMB_MIN_SAMPLES} samples (got ${bench.samples})`,
    );
  }
  const positiveMedians =
    Number.isFinite(bench.baseline_median_ms) &&
    Number.isFinite(bench.candidate_median_ms) &&
    bench.baseline_median_ms > 0 &&
    bench.candidate_median_ms > 0;
  if (!positiveMedians) {
    return failGate("perf-hill-climb median timings must be positive numbers");
  }
  const computed = Number(
    (
      ((bench.baseline_median_ms - bench.candidate_median_ms) / bench.baseline_median_ms) *
      100
    ).toFixed(2),
  );
  if (
    !Number.isFinite(bench.improvement_pct) ||
    Math.abs(bench.improvement_pct - computed) > IMPROVEMENT_PCT_TOLERANCE
  ) {
    return failGate(
      `reported improvement_pct (${bench.improvement_pct}%) does not match computed median delta (${computed}%)`,
      computed,
    );
  }
  if (computed < PERF_HILL_CLIMB_MIN_IMPROVEMENT_PCT) {
    return failGate(
      `measured speedup ${computed}% is below >=${PERF_HILL_CLIMB_MIN_IMPROVEMENT_PCT}% threshold`,
      computed,
    );
  }
  if (
    !Number.isFinite(bench.sigma_separation) ||
    bench.sigma_separation < PERF_HILL_CLIMB_MIN_SIGMA
  ) {
    return failGate(
      `sigma_separation ${bench.sigma_separation} is below >=${PERF_HILL_CLIMB_MIN_SIGMA} threshold`,
      computed,
    );
  }
  return { required: true, passed: true, computedImprovementPct: computed, reason: "" };
}

export function evaluatePerfBenchmarkGate(
  capability: AdHocCapability,
  mode: AdHocMode,
  output: AdHocStructuredOutput | null,
): BenchmarkGateEvaluation {
  if (capability !== "perf-hill-climb" || !isAdHocPrMode(mode)) {
    return NO_BENCHMARK_GATE;
  }
  if (!output) return failGate("missing structured output for perf-hill-climb benchmark gate");
  if (!output.benchmark) {
    return failGate("perf-hill-climb requires benchmark measurements in structured output");
  }
  return evaluateBenchmarkNumbers(output.benchmark);
}

function parseSingleFinding(entry: unknown): AdHocFinding | null {
  if (!isPlainRecord(entry) || typeof entry.severity !== "string") return null;
  if (!VALID_SEVERITIES.has(entry.severity)) return null;
  const title = readLine(entry.title);
  const detail = readLine(entry.detail);
  if (!title || !detail) return null;
  const pathValue = readLine(entry.path);
  return {
    severity: entry.severity as AdHocFinding["severity"],
    ...(pathValue ? { path: pathValue } : {}),
    title,
    detail,
  };
}

function parseFindings(rawFindings: unknown): readonly AdHocFinding[] {
  if (!Array.isArray(rawFindings)) return [];
  const findings: AdHocFinding[] = [];
  for (const entry of rawFindings) {
    const parsed = parseSingleFinding(entry);
    if (parsed) findings.push(parsed);
  }
  return findings;
}

function parseBenchmark(rawBench: unknown): PerfBenchmarkMetrics | undefined {
  if (!isPlainRecord(rawBench)) return undefined;
  return {
    command: readLine(rawBench.command),
    samples: readNumber(rawBench.samples),
    baseline_median_ms: readNumber(rawBench.baseline_median_ms),
    candidate_median_ms: readNumber(rawBench.candidate_median_ms),
    ...(typeof rawBench.baseline_p95_ms === "number"
      ? { baseline_p95_ms: rawBench.baseline_p95_ms }
      : {}),
    ...(typeof rawBench.candidate_p95_ms === "number"
      ? { candidate_p95_ms: rawBench.candidate_p95_ms }
      : {}),
    improvement_pct: readNumber(rawBench.improvement_pct),
    sigma_separation: readNumber(rawBench.sigma_separation),
  };
}

function parseCheck(entry: unknown): AdHocCheck {
  const { command, result, detail } = isPlainRecord(entry) ? entry : {};
  const name = readLine(command);
  if (name === "" || typeof result !== "string" || !VALID_CHECK_RESULTS.has(result)) {
    return {
      command: name || "unnamed check",
      result: "not-run",
      detail: "the report of the agent gives no readable result",
    };
  }
  return { command: name, result: result as AdHocCheck["result"], detail: readLine(detail) };
}

function parseStructuredOutput(
  raw: unknown,
  fallbackCapability: AdHocCapability,
  fallbackMode: AdHocMode,
): AdHocStructuredOutput | null {
  if (!isPlainRecord(raw) || typeof raw.status !== "string" || !VALID_STATUSES.has(raw.status)) {
    return null;
  }
  const summary = typeof raw.summary === "string" ? stripBiDiControlChars(raw.summary).trim() : "";
  if (summary === "") return null;
  const benchmark = parseBenchmark(raw.benchmark);
  return {
    status: raw.status as AdHocStructuredOutput["status"],
    capability: fallbackCapability,
    mode: fallbackMode,
    summary,
    changes: readLines(raw.changes),
    findings: parseFindings(raw.findings),
    files_changed: readLines(raw.files_changed),
    checks: Array.isArray(raw.checks) ? raw.checks.map(parseCheck) : [],
    remaining_work: readLines(raw.remaining_work),
    risk: parsePrRisk(raw.risk),
    ...(benchmark ? { benchmark } : {}),
    harness_problems: extractHarnessProblems(raw),
  };
}

export function buildRefusedAdHocResult({
  capability,
  mode,
  reason,
}: {
  readonly capability: string;
  readonly mode: string;
  readonly reason: string;
}): AdHocResultJson {
  return {
    schemaVersion: AD_HOC_RESULT_SCHEMA_VERSION,
    capability,
    mode,
    hold: false,
    outcome: "refused",
    shouldPublishPr: false,
    isDraftPr: mode === "draft-pr",
    applyHoldLabel: false,
    publishBlockedReason: reason,
    publishNextStep: "Remove this cause, then start the run again.",
    gaps: NO_GAPS,
    benchmarkGate: NO_BENCHMARK_GATE,
    harnessProblems: [],
    output: null,
  };
}

export function evaluateAdHocResult(input: EvaluateAdHocResultInput): AdHocEvaluation {
  const hold = Boolean(input.hold);
  const output = parseStructuredOutput(input.rawOutput, input.capability, input.mode);
  const harnessProblems = output?.harness_problems ?? extractHarnessProblems(input.rawOutput);
  const benchmarkGate = evaluatePerfBenchmarkGate(input.capability, input.mode, output);
  const { outcome, shouldPublishPr, publishBlockedReason, publishNextStep, gaps } =
    resolveOutcomeAndPublish(input, output, benchmarkGate);
  const isDraftPr = input.mode === "draft-pr";
  const applyHoldLabel = input.mode === "pr" && hold;

  const resultJson: AdHocResultJson = {
    schemaVersion: AD_HOC_RESULT_SCHEMA_VERSION,
    capability: input.capability,
    mode: input.mode,
    hold,
    outcome,
    shouldPublishPr,
    isDraftPr,
    applyHoldLabel,
    publishBlockedReason,
    publishNextStep,
    gaps,
    benchmarkGate,
    harnessProblems,
    output,
  };
  const reportMarkdown = renderAdHocReportMarkdown({
    textRules: input.textRules,
    capability: input.capability,
    mode: input.mode,
    hold,
    outcome,
    shouldPublishPr,
    publishBlockedReason,
    gaps,
    output,
    benchmarkGate,
    harnessProblems,
  });

  return {
    outcome,
    shouldPublishPr,
    isDraftPr,
    applyHoldLabel,
    publishBlockedReason,
    publishNextStep,
    gaps,
    benchmarkGate,
    harnessProblems,
    output,
    resultJson,
    reportMarkdown,
  };
}
