import { escapeTags, GITHUB_COMMENT_LIMIT } from "#shared/presentation/index.ts";

import type { AdHocCapability, AdHocMode } from "./ad-hoc-context.ts";
import type { AdHocGaps } from "./ad-hoc-gaps.ts";
import type {
  AdHocCheck,
  AdHocFinding,
  AdHocStructuredOutput,
  BenchmarkGateEvaluation,
  PerfBenchmarkMetrics,
} from "./ad-hoc-output.ts";
import { safeCodeSpan, safeProse, safeProseBlock, shortenText } from "./ad-hoc-prose.ts";

export interface RenderAdHocReportInput {
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly hold?: boolean | undefined;
  readonly outcome: string;
  readonly shouldPublishPr: boolean;
  readonly publishBlockedReason: string;
  readonly gaps: AdHocGaps;
  readonly output: AdHocStructuredOutput | null;
  readonly benchmarkGate: BenchmarkGateEvaluation;
  readonly harnessProblems: readonly string[];
}

export interface RenderAdHocPrBodyInput {
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly runUrl?: string | undefined;
  readonly hold?: boolean | undefined;
  readonly gaps: AdHocGaps;
  readonly output: AdHocStructuredOutput | null;
  readonly benchmarkGate?: BenchmarkGateEvaluation | undefined;
  readonly relatedIssueNumber?: number | undefined;
  readonly relatedIssueRef?: string | undefined;
  /** The one issue that the merge closes. Only the run's starter names it, never the agent. */
  readonly closesIssueNumber?: number | undefined;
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

function formatFinding({ severity, title, path, detail }: AdHocFinding): string {
  const loc = path ? ` (\`${safeCodeSpan(path)}\`)` : "";
  return escapeTags(`**[${severity}]** ${safeProse(title)}${loc}: ${safeProse(detail)}`);
}

function formatSection(heading: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [] : ["", `## ${heading}`, "", ...lines];
}

function toBullets(lines: readonly string[]): string[] {
  return lines.map((line) => `- ${line}`);
}

function formatGaps({ unfinished, unproven }: AdHocGaps): string[] {
  return [
    ...(unproven.length === 0 ? ["", "Checks: passed"] : []),
    ...formatSection("Not finished", toBullets(unfinished)),
    ...formatSection("Not proven", toBullets(unproven)),
  ];
}

const CHECK_RESULT_TEXT: Readonly<Record<AdHocCheck["result"], string>> = Object.freeze({
  passed: "passed",
  failed: "failed",
  "not-run": "not run",
});

function formatChecks(output: AdHocStructuredOutput | null, gapsAreShown: boolean): string[] {
  if (!output || output.checks.length === 0) return ["- No check was reported."];
  return output.checks.map(({ command, result, detail }) => {
    const note = detail && (result === "passed" || !gapsAreShown) ? ` (${safeProse(detail)})` : "";
    return `- \`${safeCodeSpan(command)}\`: ${CHECK_RESULT_TEXT[result]}${note}`;
  });
}

function formatOutputSections(
  output: AdHocStructuredOutput,
  gate: BenchmarkGateEvaluation,
  gapsAreShown: boolean,
): string[] {
  const remaining = gapsAreShown ? [] : output.remaining_work;
  return [
    ...formatSection("Not finished", toBullets(remaining.map(safeProse))),
    ...formatSection("Summary", [safeProseBlock(output.summary)]),
    ...formatSection("Changes", toBullets(output.changes.map(safeProse))),
    ...formatSection("Verification", formatChecks(output, gapsAreShown)),
    ...(output.benchmark ? formatBenchmarkSection(output.benchmark, gate) : []),
    ...formatSection("Findings", toBullets(output.findings.map(formatFinding))),
    ...formatSection(
      "Files Changed",
      toBullets(output.files_changed.map((file) => `\`${safeCodeSpan(file)}\``)),
    ),
  ];
}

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
    ...(params.shouldPublishPr ? formatGaps(params.gaps) : []),
    ...(params.output
      ? formatOutputSections(params.output, params.benchmarkGate, params.shouldPublishPr)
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

function buildAdHocPrChangeLines(output: AdHocStructuredOutput | null): string[] {
  if (!output) return ["The agent left no description. Compare the change with the task."];
  return output.changes.length > 0
    ? toBullets(output.changes.map(safeProse))
    : ["See the summary."];
}

function buildAdHocPrVerifyLines(
  output: AdHocStructuredOutput | null,
  benchmarkGate: BenchmarkGateEvaluation | undefined,
): string[] {
  const lines = formatChecks(output, true);
  if (output?.benchmark) {
    const b = output.benchmark;
    const speedup = benchmarkGate?.computedImprovementPct ?? b.improvement_pct;
    lines.push(
      `- Benchmark: \`${safeCodeSpan(b.command)}\` (${b.samples} samples, \`${b.baseline_median_ms} ms\` -> \`${b.candidate_median_ms} ms\`, \`${speedup}%\`, \`${b.sigma_separation}σ\`)`,
    );
  }
  return lines;
}

function linkRun(runUrl: string): string {
  return `[Run ${runUrl.split("/").at(-1)}](${runUrl})`;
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
    ...(params.runUrl ? [`- ${linkRun(params.runUrl)}, with the full report`] : []),
    ...(params.mode === "pr" && params.hold
      ? ["- Hold: `needs-human` applied for operator review."]
      : []),
  ];
}

export function renderAdHocPrBody(params: RenderAdHocPrBodyInput): string {
  const { output, runUrl } = params;
  const text = [
    ...formatGaps(params.gaps),
    ...formatSection("Summary", [
      output
        ? safeProseBlock(output.summary)
        : `The agent wrote no summary of this \`${params.capability}\` change.`,
    ]),
    ...formatSection("Changes", buildAdHocPrChangeLines(output)),
    ...formatSection("Verification", buildAdHocPrVerifyLines(output, params.benchmarkGate)),
  ].join("\n");
  const related = formatSection("Related", buildAdHocPrRelatedLines(params)).join("\n");
  const source = runUrl ? `${linkRun(runUrl)} has the full report` : "the run has the full report";
  return `${shortenText(
    text.trim(),
    GITHUB_COMMENT_LIMIT - related.length - 1,
    `\n\nThis text is shortened; ${source}.`,
  )}\n${related}`;
}
