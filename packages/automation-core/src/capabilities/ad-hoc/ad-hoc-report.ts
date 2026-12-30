import { boundPrBody, sanitizeInlineText, sanitizeProseLine } from "#shared/presentation/index.ts";

import type { AdHocCapability, AdHocMode } from "./ad-hoc-context.ts";

export interface AdHocFinding {
  readonly severity: "high" | "medium" | "low" | "info";
  readonly path?: string | undefined;
  readonly title: string;
  readonly detail: string;
}

export interface PerfBenchmarkMetrics {
  readonly command: string;
  readonly samples: number;
  readonly baseline_median_ms: number;
  readonly candidate_median_ms: number;
  readonly baseline_p95_ms?: number | undefined;
  readonly candidate_p95_ms?: number | undefined;
  readonly improvement_pct: number;
  readonly sigma_separation: number;
}

export interface AdHocStructuredOutput {
  readonly status: "changes-proposed" | "clean" | "findings-reported" | "skipped";
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly summary: string;
  readonly findings: readonly AdHocFinding[];
  readonly files_changed: readonly string[];
  readonly verification_command: string;
  readonly verification_passed: boolean;
  readonly benchmark?: PerfBenchmarkMetrics | undefined;
  readonly harness_problems: readonly string[];
}

export interface BenchmarkGateEvaluation {
  readonly required: boolean;
  readonly passed: boolean;
  readonly computedImprovementPct: number | null;
  readonly reason: string;
}

export interface RenderAdHocReportInput {
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly hold?: boolean | undefined;
  readonly outcome: string;
  readonly shouldPublishPr: boolean;
  readonly publishBlockedReason: string;
  readonly output: AdHocStructuredOutput | null;
  readonly benchmarkGate: BenchmarkGateEvaluation;
  readonly harnessProblems: readonly string[];
}

export interface RenderAdHocPrBodyInput {
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly runId?: string | undefined;
  readonly hold?: boolean | undefined;
  readonly output: AdHocStructuredOutput | null;
  readonly benchmarkGate?: BenchmarkGateEvaluation | undefined;
  readonly relatedIssueNumber?: number | undefined;
  readonly relatedIssueRef?: string | undefined;
  /** The one issue that the merge closes. Only the run's starter names it, never the agent. */
  readonly closesIssueNumber?: number | undefined;
}

const CLOSING_KEYWORD_RE =
  /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/(\d+)|(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?(?:#|gh-)(\d+))\b/giu;

function safeProse(text: string): string {
  return sanitizeProseLine(
    sanitizeInlineText(text).replace(
      CLOSING_KEYWORD_RE,
      (_m, verb: string, urlNum: string | undefined, refNum: string | undefined) =>
        `${verb} (ref ${urlNum ?? refNum ?? ""})`,
    ),
  );
}

function safeCodeSpan(text: string): string {
  return safeProse(text).replaceAll("`", "'");
}

function formatP95(value: number | undefined): string {
  return value === undefined ? "" : ` (p95 \`${value} ms\`)`;
}

function formatBenchmarkSection(
  benchmark: PerfBenchmarkMetrics,
  gate: BenchmarkGateEvaluation,
): string[] {
  const speedup = gate.computedImprovementPct ?? benchmark.improvement_pct;
  return [
    "",
    "## Benchmark Evidence",
    "",
    `- Command: \`${safeCodeSpan(benchmark.command)}\``,
    `- Samples: \`${benchmark.samples}\``,
    `- Baseline median: \`${benchmark.baseline_median_ms} ms\`${formatP95(benchmark.baseline_p95_ms)}`,
    `- Candidate median: \`${benchmark.candidate_median_ms} ms\`${formatP95(benchmark.candidate_p95_ms)}`,
    `- Speedup: \`${speedup}%\` (\`${benchmark.sigma_separation}σ\`)`,
    `- Gate: \`${gate.passed ? "PASS" : "BLOCKED"}\``,
  ];
}

function formatFindingsSection(findings: readonly AdHocFinding[]): string[] {
  if (findings.length === 0) return [];
  return [
    "",
    "## Findings",
    "",
    ...findings.map((finding) => {
      const loc = finding.path ? ` (\`${safeCodeSpan(finding.path)}\`)` : "";
      return `- **[${finding.severity}]** ${safeProse(finding.title)}${loc}: ${safeProse(finding.detail)}`;
    }),
  ];
}

function formatFilesSection(files: readonly string[]): string[] {
  if (files.length === 0) return [];
  return ["", "## Files Changed", "", ...files.map((file) => `- \`${safeCodeSpan(file)}\``)];
}

function formatVerification(output: AdHocStructuredOutput | null): string {
  if (!output?.verification_command) return "`not run`";
  const status = output.verification_passed ? "pass" : "fail";
  return `\`${safeCodeSpan(output.verification_command)}\` (\`${status}\`)`;
}

function formatOutputSections(
  output: AdHocStructuredOutput,
  gate: BenchmarkGateEvaluation,
): string[] {
  return [
    `- **Verification:** ${formatVerification(output)}`,
    "",
    "## Summary",
    "",
    safeProse(output.summary),
    ...(output.benchmark ? formatBenchmarkSection(output.benchmark, gate) : []),
    ...formatFindingsSection(output.findings),
    ...formatFilesSection(output.files_changed),
  ];
}

const MAX_PR_FIX_FILES = 12;

export function renderAdHocReportMarkdown(params: RenderAdHocReportInput): string {
  const publishLabel = params.mode === "pr" ? "Publish PR" : "Publish Draft PR";
  const holdLines =
    params.mode === "pr" && params.hold
      ? [
          params.shouldPublishPr
            ? "- **Hold:** `true` (`needs-human` applied on non-draft PR)"
            : "- **Hold requested:** `true` (PR not published)",
        ]
      : [];
  const lines = [
    `# Ad-Hoc Agent Report: \`${params.capability}\` (\`${params.mode}\`)`,
    "",
    `- **Outcome:** \`${params.outcome}\``,
    `- **${publishLabel}:** \`${params.shouldPublishPr}\``,
    ...holdLines,
    ...(params.publishBlockedReason
      ? [`- **Publish Gate Note:** ${safeProse(params.publishBlockedReason)}`]
      : []),
    ...(params.output
      ? formatOutputSections(params.output, params.benchmarkGate)
      : ["", "No valid structured agent output was produced."]),
    "",
    "## Harness Problems",
    "",
    ...(params.harnessProblems.length === 0
      ? ["None reported."]
      : params.harnessProblems.map((problem) => `- ${safeProse(problem)}`)),
    "",
  ];
  return lines.join("\n");
}

function buildAdHocPrFixLines(
  capability: AdHocCapability,
  output: AdHocStructuredOutput | null,
): string[] {
  const files = output?.files_changed ?? [];
  if (files.length > 0) {
    const shown = files
      .slice(0, MAX_PR_FIX_FILES)
      .map((file) => `- Updated \`${safeCodeSpan(file)}\``);
    const remaining = files.length - shown.length;
    if (remaining > 0) {
      shown.push(`- ... and ${remaining} more file(s)`);
    }
    return shown;
  }
  const findings = (output?.findings ?? []).slice(0, 5);
  if (findings.length > 0) {
    return findings.map((finding) => {
      const loc = finding.path ? ` (\`${safeCodeSpan(finding.path)}\`)` : "";
      return `- ${safeProse(finding.title)}${loc}`;
    });
  }
  return [`- Applied verified \`${capability}\` edits.`];
}

function buildAdHocPrVerifyLines(
  output: AdHocStructuredOutput | null,
  benchmarkGate: BenchmarkGateEvaluation | undefined,
): string[] {
  const lines = [`- ${formatVerification(output)}`];
  if (output?.benchmark) {
    const b = output.benchmark;
    const speedup = benchmarkGate?.computedImprovementPct ?? b.improvement_pct;
    lines.push(
      `- Benchmark: \`${safeCodeSpan(b.command)}\` (${b.samples} samples, \`${b.baseline_median_ms} ms\` -> \`${b.candidate_median_ms} ms\`, \`${speedup}%\`, \`${b.sigma_separation}σ\`)`,
    );
  }
  return lines;
}

function buildAdHocPrRelatedLines(params: RenderAdHocPrBodyInput): string[] {
  const explicitRef = params.relatedIssueRef?.trim() ?? "";
  const hasIssue =
    typeof params.relatedIssueNumber === "number" &&
    Number.isInteger(params.relatedIssueNumber) &&
    params.relatedIssueNumber > 0;
  const source = explicitRef || (hasIssue ? `#${params.relatedIssueNumber}` : "");
  const closed = params.closesIssueNumber === undefined ? "" : `#${params.closesIssueNumber}`;
  const issueLines = [
    ...(closed ? [`Closes ${closed}`] : []),
    ...(source && source !== closed ? [`Refs: ${source}`] : []),
  ];
  if (issueLines.length === 0) {
    issueLines.push(`No related issue: ad-hoc dispatch (${params.capability})`);
  }
  return [
    ...issueLines,
    ...(params.runId ? [`- Ad-hoc run: \`${safeCodeSpan(params.runId)}\``] : []),
    ...(params.mode === "pr" && params.hold
      ? ["- Hold: `needs-human` applied for operator review."]
      : []),
  ];
}

export function renderAdHocPrBody(params: RenderAdHocPrBodyInput): string {
  const summary = params.output?.summary
    ? safeProse(params.output.summary)
    : `Ad-hoc \`${params.capability}\` changes (${params.mode}).`;
  const raw = [
    "## Summary",
    `- ${summary}`,
    "",
    "## Fix",
    ...buildAdHocPrFixLines(params.capability, params.output),
    "",
    "## Verification",
    ...buildAdHocPrVerifyLines(params.output, params.benchmarkGate),
    "",
    "## Related",
    ...buildAdHocPrRelatedLines(params),
  ].join("\n");
  return boundPrBody(raw);
}
