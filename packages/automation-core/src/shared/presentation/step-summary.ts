import {
  escapeMarkdownTableCell,
  normalizeEmDashes,
  sanitizeInlineText,
  sanitizeMultilineText,
} from "./sanitizer.ts";
import {
  formatShaSuffix,
  renderLinksLine,
  renderPartitionTable,
  renderProvenanceLine,
  type StickyCardLink,
  type StickyJudgeProvenance,
  type StickyPartitionRow,
  shouldExpandStickyDetails,
} from "./sticky-comment.ts";

export interface StageStepSummaryInput {
  readonly stage?: string | undefined;
  readonly stageId?: string | undefined;
  readonly outcome?: string | undefined;
  readonly status?: string | undefined;
  readonly sha?: string | undefined;
  readonly summary?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly findingsCount?: number | undefined;
  readonly findings?: readonly { readonly message: string }[] | undefined;
  readonly provenance?: StickyJudgeProvenance | undefined;
  readonly partitions?: readonly StickyPartitionRow[] | undefined;
  readonly links?: readonly StickyCardLink[] | undefined;
  readonly detailsBody?: string | undefined;
}

export interface FrontierEntrySummary {
  readonly prNumber: number;
  readonly title: string;
  readonly state: string;
  readonly reason: string;
}

export interface FrontierStepSummaryInput {
  readonly heading: string;
  readonly entries: readonly FrontierEntrySummary[];
}

const OUTCOME_BADGES: Readonly<Record<string, string>> = {
  pass: "PASS",
  clean: "PASS",
  ready: "READY",
  fail: "FAIL",
  failure: "FAIL",
  blocked: "BLOCKED",
  error: "ERROR",
  warn: "WARN",
  warning: "WARN",
  skipped: "SKIP",
  skip: "SKIP",
  "needs-human": "NEEDS_HUMAN",
  "action-required": "ACTION_REQUIRED",
};

const SEVERITY_BADGES: Readonly<Record<string, string>> = {
  critical: "[CRITICAL]",
  high: "[HIGH]",
  medium: "[MEDIUM]",
  low: "[LOW]",
  info: "[INFO]",
};

export function formatOutcomeBadge(outcome: string): string {
  const normalized = outcome.trim().toLowerCase();
  return OUTCOME_BADGES[normalized] ?? sanitizeInlineText(outcome).toUpperCase();
}

export function formatSeverityBadge(severity: string): string {
  const normalized = severity.trim().toLowerCase();
  return SEVERITY_BADGES[normalized] ?? `[${sanitizeInlineText(severity).toUpperCase()}]`;
}

function renderMetadataLine(input: StageStepSummaryInput): string {
  const findingsCount = input.findingsCount ?? input.findings?.length;
  const parts: string[] = [];
  if (findingsCount !== undefined) {
    parts.push(`Findings: ${findingsCount}`);
  }
  if (input.durationMs !== undefined) {
    parts.push(`Duration: ${Math.max(0, Math.round(input.durationMs))}ms`);
  }
  return parts.join(" | ");
}

function renderDetails(detailsBody: string, isExpanded: boolean): readonly string[] {
  return [
    isExpanded ? "<details open>" : "<details>",
    "<summary>Stage details</summary>",
    "",
    sanitizeMultilineText(detailsBody),
    "",
    "</details>",
  ];
}

export function renderStageStepSummary(input: StageStepSummaryInput): string {
  const stageName = input.stage ?? input.stageId ?? "unknown";
  const outcomeValue = input.outcome ?? input.status ?? "unknown";
  const badge = formatOutcomeBadge(outcomeValue);
  const lines: string[] = [
    `### ${sanitizeInlineText(stageName)} - ${badge}${formatShaSuffix(input.sha)}`,
  ];
  const addSection = (...section: readonly string[]) => lines.push("", ...section);

  const metadataLine = renderMetadataLine(input);
  if (metadataLine !== "") addSection(metadataLine);
  if (input.summary?.trim()) addSection(sanitizeMultilineText(input.summary));
  if (input.provenance !== undefined) addSection(renderProvenanceLine(input.provenance));
  const linksLine = input.links === undefined ? undefined : renderLinksLine(input.links);
  if (linksLine !== undefined) addSection(linksLine);
  if (input.partitions?.length) {
    addSection(
      ...renderPartitionTable(input.partitions, (outcome) =>
        escapeMarkdownTableCell(formatOutcomeBadge(outcome)),
      ),
    );
  }
  if (input.detailsBody?.trim()) {
    addSection(...renderDetails(input.detailsBody, shouldExpandStickyDetails(outcomeValue)));
  }
  return normalizeEmDashes(lines.join("\n"));
}

export function formatFrontierStepSummary(input: FrontierStepSummaryInput): string {
  const lines: string[] = [
    `### ${sanitizeInlineText(input.heading)}`,
    "",
    "| PR | State | Title | Reason |",
    "| --- | --- | --- | --- |",
  ];
  for (const entry of input.entries) {
    lines.push(
      `| #${entry.prNumber} | ${escapeMarkdownTableCell(entry.state)} | ${escapeMarkdownTableCell(entry.title)} | ${escapeMarkdownTableCell(entry.reason)} |`,
    );
  }
  return normalizeEmDashes(lines.join("\n"));
}
