import {
  escapeMarkdownTableCell,
  normalizeEmDashes,
  sanitizeInlineText,
  sanitizeLinkUrl,
  sanitizeMultilineText,
} from "./sanitizer.ts";
import {
  formatFindingsCell,
  formatShortSha,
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

/** Render a concise uppercase text badge for a stage or check outcome. */
export function formatOutcomeBadge(outcome: string): string {
  const normalized = outcome.trim().toLowerCase();
  return (
    OUTCOME_BADGES[normalized] ?? sanitizeInlineText(outcome).toUpperCase()
  );
}

/** Render a normalized severity badge string. */
export function formatSeverityBadge(severity: string): string {
  const normalized = severity.trim().toLowerCase();
  return (
    SEVERITY_BADGES[normalized] ??
    `[${sanitizeInlineText(severity).toUpperCase()}]`
  );
}

/**
 * Pure 0-I/O GitHub Step Summary renderer for a single automation stage.
 * Callers persist the returned Markdown via runtime `writeStepSummary`.
 */
export function formatStageStepSummary(input: StageStepSummaryInput): string {
  const stageName = input.stage ?? input.stageId ?? "unknown";
  const outcomeValue = input.outcome ?? input.status ?? "unknown";
  const badge = formatOutcomeBadge(outcomeValue);
  const shaSuffix =
    input.sha !== undefined && input.sha.trim().length > 0
      ? ` (\`${formatShortSha(input.sha)}\`)`
      : "";
  const lines: string[] = [
    `### ${sanitizeInlineText(stageName)} - ${badge}${shaSuffix}`,
  ];
  const metadataParts: string[] = [];
  const findingsCount = input.findingsCount ?? input.findings?.length;
  if (findingsCount !== undefined) {
    metadataParts.push(`Findings: ${findingsCount}`);
  }
  if (input.durationMs !== undefined) {
    metadataParts.push(
      `Duration: ${Math.max(0, Math.round(input.durationMs))}ms`,
    );
  }
  if (metadataParts.length > 0) {
    lines.push("", metadataParts.join(" | "));
  }
  if (input.summary !== undefined && input.summary.trim().length > 0) {
    lines.push("", sanitizeMultilineText(input.summary));
  }
  if (input.provenance !== undefined) {
    lines.push(
      "",
      `Judge: \`${sanitizeInlineText(input.provenance.resolvedModelId)}\` (catalog \`${formatShortSha(input.provenance.catalogSha)}\`, rubric \`${formatShortSha(input.provenance.rubricHash)}\`)`,
    );
  }
  if (input.links !== undefined && input.links.length > 0) {
    const safeLinks = input.links
      .map((link) => {
        const safeUrl = sanitizeLinkUrl(link.url);
        return safeUrl === undefined
          ? undefined
          : `[${sanitizeInlineText(link.label)}](${safeUrl})`;
      })
      .filter((item): item is string => item !== undefined);
    if (safeLinks.length > 0) {
      lines.push("", safeLinks.join(" | "));
    }
  }
  if (input.partitions !== undefined && input.partitions.length > 0) {
    lines.push(
      "",
      "| Partition | Outcome | Findings | Summary |",
      "| --- | --- | ---: | --- |",
    );
    for (const row of input.partitions) {
      lines.push(
        `| ${escapeMarkdownTableCell(row.partition)} | ${formatOutcomeBadge(row.outcome)} | ${formatFindingsCell(row.findingsCount)} | ${escapeMarkdownTableCell(row.summary)} |`,
      );
    }
  }
  if (input.detailsBody !== undefined && input.detailsBody.trim().length > 0) {
    const openTag = shouldExpandStickyDetails(outcomeValue)
      ? "<details open>"
      : "<details>";
    lines.push(
      "",
      openTag,
      "<summary>Stage details</summary>",
      "",
      sanitizeMultilineText(input.detailsBody),
      "",
      "</details>",
    );
  }
  return normalizeEmDashes(lines.join("\n"));
}

/** Alias preserving expected caller naming for 0-I/O step summary rendering. */
export const renderStageStepSummary = formatStageStepSummary;

/** Render a concise Markdown table for a stacked-PR merge frontier evaluation. */
export function formatFrontierStepSummary(
  input: FrontierStepSummaryInput,
): string {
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
