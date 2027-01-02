import { escapeTags, renderPrText } from "#shared/presentation/index.ts";
import type { TextNames } from "#shared/text-rules/index.ts";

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
  readonly textRules: TextNames;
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
  readonly textRules: TextNames;
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly runUrl?: string | undefined;
  readonly hold?: boolean | undefined;
  /** Where a person approves a held pull request; without it, the label `needs-human` holds it. */
  readonly approvalEnvironment?: string | undefined;
  readonly gaps: AdHocGaps;
  readonly output: AdHocStructuredOutput | null;
  readonly benchmarkGate?: BenchmarkGateEvaluation | undefined;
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

function formatGaps({ unfinished, failed, unverified }: AdHocGaps): string[] {
  const unproven = [...failed, ...unverified];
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
  { pullRequest: { headings } }: TextNames,
): string[] {
  const remaining = gapsAreShown ? [] : output.remaining_work;
  return [
    ...formatSection("Not finished", toBullets(remaining.map(safeProse))),
    ...formatSection(headings.summary, [safeProseBlock(output.summary)]),
    ...formatSection("Changes", toBullets(output.changes.map(safeProse))),
    ...formatSection(headings.verification, formatChecks(output, gapsAreShown)),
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
            ? "- **Hold:** `true` (the pull request waits for a person)"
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
      ? formatOutputSections(
          params.output,
          params.benchmarkGate,
          params.shouldPublishPr,
          params.textRules,
        )
      : ["", "No valid structured agent output was produced."]),
    ...(params.harnessProblems.length === 0
      ? []
      : ["", "## Environment Problems", "", ...toBullets(params.harnessProblems.map(safeProse))]),
    "",
  ];
  return lines.join("\n");
}

function buildAdHocPrSummary(params: RenderAdHocPrBodyInput): string {
  const { capability, mode, hold, gaps, output, relatedIssueRef = "", closesIssueNumber } = params;
  const source = relatedIssueRef.trim();
  const isSourceOpen = source !== "" && source !== `#${closesIssueNumber}`;
  return [
    ...(gaps.unfinished.length > 0
      ? ["This change is not finished:", toBullets(gaps.unfinished).join("\n")]
      : []),
    output
      ? safeProseBlock(output.summary)
      : `The agent wrote no summary of this \`${capability}\` change. Compare the change with the task.`,
    toBullets((output?.changes ?? []).map(safeProse)).join("\n"),
    ...(isSourceOpen ? [`The task comes from ${source}, which stays open.`] : []),
    ...(mode === "pr" && hold
      ? [
          params.approvalEnvironment
            ? `This pull request merges only after a trusted person approved it in the environment \`${params.approvalEnvironment}\`.`
            : "The label `needs-human` holds this pull request until a person has reviewed it.",
        ]
      : []),
  ]
    .filter((block) => block !== "")
    .join("\n\n");
}

function buildAdHocPrChecks(params: RenderAdHocPrBodyInput): string {
  const { output, benchmarkGate, runUrl } = params;
  const ran = output?.checks.filter(({ result }) => result !== "not-run") ?? [];
  const lines = output && ran.length > 0 ? formatChecks({ ...output, checks: ran }, false) : [];
  if (output?.benchmark) {
    const b = output.benchmark;
    const speedup = benchmarkGate?.computedImprovementPct ?? b.improvement_pct;
    lines.push(
      `- Benchmark: \`${safeCodeSpan(b.command)}\` (${b.samples} samples, \`${b.baseline_median_ms} ms\` -> \`${b.candidate_median_ms} ms\`, \`${speedup}%\`, \`${b.sigma_separation}σ\`)`,
    );
  }
  return [lines.join("\n"), ...(runUrl ? [`${linkRun(runUrl)} has the full report.`] : [])]
    .filter((block) => block !== "")
    .join("\n\n");
}

function linkRun(runUrl: string): string {
  return `[Run ${runUrl.split("/").at(-1)}](${runUrl})`;
}

export function renderAdHocPrBody(params: RenderAdHocPrBodyInput): string {
  const { gaps, output, runUrl, closesIssueNumber } = params;
  const source = runUrl ? `${linkRun(runUrl)} has the full report` : "the run has the full report";
  const notice = `\n\nThis text is shortened; ${source}.`;
  return renderPrText(
    {
      summary: buildAdHocPrSummary(params),
      verification: buildAdHocPrChecks(params),
      unverified: gaps.unverified,
      risk: output?.risk,
      cleanRiskText: safeProse,
      closingRefs: closesIssueNumber === undefined ? [] : [`#${closesIssueNumber}`],
      shorten: (text, maxLength) => shortenText(text, maxLength, notice),
    },
    params.textRules,
  );
}
