import { stripBiDiControlChars } from "#shared/presentation/index.ts";

import { type AdHocCapability, type AdHocMode, isAdHocPrMode } from "./ad-hoc-context.ts";
import { findExcludedPatchPaths, inspectPatchPaths } from "./ad-hoc-patch.ts";
import {
  type AdHocFinding,
  type AdHocStructuredOutput,
  type BenchmarkGateEvaluation,
  type PerfBenchmarkMetrics,
  renderAdHocReportMarkdown,
} from "./ad-hoc-report.ts";

export type { AdHocFinding, AdHocStructuredOutput, BenchmarkGateEvaluation, PerfBenchmarkMetrics };

export const PERF_HILL_CLIMB_MIN_IMPROVEMENT_PCT = 10;
export const PERF_HILL_CLIMB_MIN_SIGMA = 3;
export const PERF_HILL_CLIMB_MIN_SAMPLES = 5;
const IMPROVEMENT_PCT_TOLERANCE = 0.5;
const MAX_HARNESS_PROBLEMS = 10;
const MAX_PROBLEM_CHARS = 300;
const VALID_STATUSES = new Set(["changes-proposed", "clean", "findings-reported", "skipped"]);
const VALID_SEVERITIES = new Set(["high", "medium", "low", "info"]);

export type AdHocPushStatus =
  "not-applicable" | "pushed" | "not-pushed" | "failed" | "skipped" | "pr-mint-skipped";

export interface EvaluateAdHocResultInput {
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly hold?: boolean | undefined;
  readonly rawOutput: unknown;
  readonly hasNonEmptyPatch: boolean;
  readonly patchText?: string | undefined;
  readonly excludePaths?: readonly string[] | undefined;
  readonly agentOutcome: string;
  readonly openPrLimitReached?: boolean | undefined;
  readonly pushStatus?: AdHocPushStatus | undefined;
}

export interface AdHocEvaluation {
  readonly outcome: "changes-proposed" | "clean" | "findings-reported" | "skipped" | "failed";
  readonly shouldPublishPr: boolean;
  readonly isDraftPr: boolean;
  readonly applyHoldLabel: boolean;
  readonly publishBlockedReason: string;
  readonly benchmarkGate: BenchmarkGateEvaluation;
  readonly harnessProblems: readonly string[];
  readonly output: AdHocStructuredOutput | null;
  readonly resultJson: Readonly<Record<string, unknown>>;
  readonly reportMarkdown: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeLine(value: string, maxChars: number): string {
  return stripBiDiControlChars(value).replace(/\s+/gu, " ").trim().slice(0, maxChars);
}

function readNumber(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

export function extractHarnessProblems(rawOutput: unknown): readonly string[] {
  if (!isPlainRecord(rawOutput)) return [];
  const candidates = [rawOutput.harness_problems, rawOutput.harnessProblems].flatMap((entry) =>
    Array.isArray(entry) ? entry : [],
  );
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const item of candidates) {
    if (typeof item !== "string") continue;
    const cleaned = sanitizeLine(item, MAX_PROBLEM_CHARS);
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
    return { required: false, passed: true, computedImprovementPct: null, reason: "" };
  }
  if (!output) return failGate("missing structured output for perf-hill-climb benchmark gate");
  if (!output.verification_passed) {
    return failGate("perf-hill-climb requires verification_passed=true before opening a PR");
  }
  if (!output.benchmark) {
    return failGate("perf-hill-climb requires benchmark measurements in structured output");
  }
  return evaluateBenchmarkNumbers(output.benchmark);
}

function parseSingleFinding(entry: unknown): AdHocFinding | null {
  if (!isPlainRecord(entry) || typeof entry.severity !== "string") return null;
  if (!VALID_SEVERITIES.has(entry.severity)) return null;
  const title = typeof entry.title === "string" ? sanitizeLine(entry.title, 200) : "";
  const detail = typeof entry.detail === "string" ? sanitizeLine(entry.detail, 600) : "";
  if (!title || !detail) return null;
  const pathValue =
    typeof entry.path === "string" && entry.path.trim() !== ""
      ? sanitizeLine(entry.path, 256)
      : undefined;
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
    command: typeof rawBench.command === "string" ? sanitizeLine(rawBench.command, 300) : "",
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

function parseFilesChanged(rawFiles: unknown): readonly string[] {
  if (!Array.isArray(rawFiles)) return [];
  return rawFiles
    .filter((f): f is string => typeof f === "string" && f.trim() !== "")
    .map((f) => sanitizeLine(f, 256));
}

function parseStructuredOutput(
  raw: unknown,
  fallbackCapability: AdHocCapability,
  fallbackMode: AdHocMode,
): AdHocStructuredOutput | null {
  if (!isPlainRecord(raw) || typeof raw.status !== "string" || !VALID_STATUSES.has(raw.status)) {
    return null;
  }
  const summary = typeof raw.summary === "string" ? sanitizeLine(raw.summary, 1200) : "";
  if (summary === "") return null;
  const benchmark = parseBenchmark(raw.benchmark);
  return {
    status: raw.status as AdHocStructuredOutput["status"],
    capability: fallbackCapability,
    mode: fallbackMode,
    summary,
    findings: parseFindings(raw.findings),
    files_changed: parseFilesChanged(raw.files_changed),
    verification_command:
      typeof raw.verification_command === "string"
        ? sanitizeLine(raw.verification_command, 300)
        : "",
    verification_passed: typeof raw.verification_passed === "boolean" && raw.verification_passed,
    ...(benchmark ? { benchmark } : {}),
    harness_problems: extractHarnessProblems(raw),
  };
}

function resolveDraftPublishOutcome(
  input: EvaluateAdHocResultInput,
  output: AdHocStructuredOutput,
  benchmarkGate: BenchmarkGateEvaluation,
): {
  readonly outcome: AdHocEvaluation["outcome"];
  readonly shouldPublishPr: boolean;
  readonly publishBlockedReason: string;
} {
  if (input.openPrLimitReached) {
    return {
      outcome: "skipped",
      shouldPublishPr: false,
      publishBlockedReason: "open PR cap reached for capability",
    };
  }
  if (!input.hasNonEmptyPatch) {
    return {
      outcome: "clean",
      shouldPublishPr: false,
      publishBlockedReason: "exported patch is empty",
    };
  }
  if (!output.verification_command || !output.verification_passed) {
    return {
      outcome: "failed",
      shouldPublishPr: false,
      publishBlockedReason: "a verification_command and verification_passed=true are required",
    };
  }
  if (!benchmarkGate.passed) {
    return { outcome: "clean", shouldPublishPr: false, publishBlockedReason: benchmarkGate.reason };
  }
  const excludePaths = input.excludePaths ?? [];
  if (excludePaths.length > 0 && inspectPatchPaths(input.patchText ?? "").unparsedBlocks > 0) {
    return {
      outcome: "failed",
      shouldPublishPr: false,
      publishBlockedReason:
        "exported patch contains unparsable diff header(s); exclude_paths failed closed",
    };
  }
  const excludedHits = findExcludedPatchPaths(input.patchText ?? "", excludePaths);
  if (excludedHits.length > 0) {
    return {
      outcome: "failed",
      shouldPublishPr: false,
      publishBlockedReason: `exported patch modifies excluded path(s): ${excludedHits.join(", ")}`,
    };
  }
  if (input.pushStatus === "failed") {
    return {
      outcome: "failed",
      shouldPublishPr: false,
      publishBlockedReason: "branch push job failed or patch was rejected",
    };
  }
  if (input.pushStatus === "pr-mint-skipped") {
    return {
      outcome: "skipped",
      shouldPublishPr: false,
      publishBlockedReason:
        "verified branch was pushed, but draft PR token mint was skipped or unavailable",
    };
  }
  if (input.pushStatus === "not-pushed" || input.pushStatus === "skipped") {
    return {
      outcome: "skipped",
      shouldPublishPr: false,
      publishBlockedReason:
        "verified branch was not pushed (broker disabled or kill switch active)",
    };
  }
  return { outcome: "changes-proposed", shouldPublishPr: true, publishBlockedReason: "" };
}

function resolveOutcomeAndPublish(
  input: EvaluateAdHocResultInput,
  output: AdHocStructuredOutput | null,
  benchmarkGate: BenchmarkGateEvaluation,
): {
  readonly outcome: AdHocEvaluation["outcome"];
  readonly shouldPublishPr: boolean;
  readonly publishBlockedReason: string;
} {
  if (input.agentOutcome !== "success" || !output) {
    const reason =
      input.agentOutcome === "success"
        ? "invalid or missing structured output"
        : `agent stage outcome was ${input.agentOutcome || "unknown"}`;
    return { outcome: "failed", shouldPublishPr: false, publishBlockedReason: reason };
  }
  if (!isAdHocPrMode(input.mode)) {
    const unverifiedClean =
      input.mode === "verify" &&
      output.status === "clean" &&
      (!output.verification_passed || output.verification_command.trim() === "");
    const outcome =
      output.status === "changes-proposed" || unverifiedClean ? "findings-reported" : output.status;
    return { outcome, shouldPublishPr: false, publishBlockedReason: "" };
  }
  if (output.status !== "changes-proposed") {
    return { outcome: output.status, shouldPublishPr: false, publishBlockedReason: "" };
  }
  return resolveDraftPublishOutcome(input, output, benchmarkGate);
}

export function evaluateAdHocResult(input: EvaluateAdHocResultInput): AdHocEvaluation {
  const hold = Boolean(input.hold);
  const output = parseStructuredOutput(input.rawOutput, input.capability, input.mode);
  const harnessProblems = output?.harness_problems ?? extractHarnessProblems(input.rawOutput);
  const benchmarkGate = evaluatePerfBenchmarkGate(input.capability, input.mode, output);
  const { outcome, shouldPublishPr, publishBlockedReason } = resolveOutcomeAndPublish(
    input,
    output,
    benchmarkGate,
  );
  const isDraftPr = input.mode === "draft-pr";
  const applyHoldLabel = input.mode === "pr" && hold;

  const resultJson: Readonly<Record<string, unknown>> = {
    schemaVersion: 1,
    capability: input.capability,
    mode: input.mode,
    hold,
    outcome,
    shouldPublishPr,
    isDraftPr,
    applyHoldLabel,
    publishBlockedReason,
    benchmarkGate,
    harnessProblems,
    output,
  };
  const reportMarkdown = renderAdHocReportMarkdown({
    capability: input.capability,
    mode: input.mode,
    hold,
    outcome,
    shouldPublishPr,
    publishBlockedReason,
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
    benchmarkGate,
    harnessProblems,
    output,
    resultJson,
    reportMarkdown,
  };
}
