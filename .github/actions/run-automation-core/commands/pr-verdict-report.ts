/**
 * Pure formatting helpers and full `pr-review-verdict` PR artifact renderer
 * shared by `pr-verdict-comment.ts` and payload staging.
 */

import {
  CODEX_FALLBACK_PROVENANCE,
  type ReducedPipelineVerdicts,
} from "#automation-core";
import {
  formatShortSha,
  neutralizeHtmlComments,
  neutralizeMentions,
  normalizeEmDashes,
  type StickyJudgeProvenance,
  sanitizeInlineText,
  stripBiDiControlChars,
} from "#automation-core/presentation";
import { redactSensitiveTokens } from "#automation-core/runtime";

const MAX_REASONS = 20;

export interface OverlapItem {
  readonly prNumber?: unknown;
  readonly overlappingFiles?: readonly unknown[];
}

export interface VerdictHeadingInput {
  readonly pipelineOutcome?: string;
  readonly specStatus?: string;
  readonly verifyHold?: boolean;
  readonly failureReasons?: readonly unknown[];
  readonly holdReasons?: readonly unknown[];
  readonly degradedReasons?: readonly unknown[];
  readonly advisoryReasons?: readonly unknown[];
  readonly findingsSummary?: readonly unknown[];
  readonly codeFindingsCount?: unknown;
  readonly securityFindingsCount?: unknown;
}

export interface NormalizedCommentContext {
  readonly highRiskFiles: readonly string[];
  readonly overlaps: readonly OverlapItem[];
  readonly partitionCount: string;
  readonly coverageMode: string;
  readonly riskTier: string;
  readonly riskScore: string;
}

/**
 * Keep untrusted text on one line without HTML, Markdown links/images, tokens,
 * or accidental `#N` GitHub issue auto-links. Escape `#` before `[`/`]` so the
 * numeric HTML entities `&#91;` and `&#93;` are not double-escaped.
 */
export function inlineText(value: unknown): string {
  return redactSensitiveTokens(
    stripBiDiControlChars(String(value ?? "")).replaceAll(/\s+/gu, " "),
  )
    .replaceAll("`", "'")
    .replaceAll("<", "&lt;")
    .replaceAll("#", "&#35;")
    .replaceAll("[", "&#91;")
    .replaceAll("]", "&#93;")
    .replaceAll(/[\\*_]/gu, "\\$&");
}

function hasPassWarnings(rec: VerdictHeadingInput): boolean {
  return (
    rec.specStatus === "fail" ||
    (rec.advisoryReasons?.length ?? 0) > 0 ||
    (rec.degradedReasons?.length ?? 0) > 0 ||
    (rec.holdReasons?.length ?? 0) > 0 ||
    (rec.failureReasons?.length ?? 0) > 0 ||
    (rec.findingsSummary?.length ?? 0) > 0 ||
    Number(rec.codeFindingsCount ?? 0) > 0 ||
    Number(rec.securityFindingsCount ?? 0) > 0
  );
}

/** Compute an accurate human heading for a reduced PR verdict outcome. */
export function headingForOutcome(input: VerdictHeadingInput | string): string {
  const rec: VerdictHeadingInput =
    typeof input === "string" ? { pipelineOutcome: input } : input;
  const outcome = String(rec.pipelineOutcome ?? "fail");
  if (outcome === "hold") return "Pull Request Review On Hold";
  if (outcome !== "pass") return "Pull Request Review Failed";
  if (rec.specStatus === "hold" || Boolean(rec.verifyHold)) {
    return "Pull Request Review Passed (Spec Hold)";
  }
  return hasPassWarnings(rec)
    ? "Pull Request Review Passed with Warnings"
    : "Pull Request Review Passed";
}

function reasonLines(label: string, reasons: readonly string[]): string[] {
  const lines = reasons
    .slice(0, MAX_REASONS)
    .map((reason) => `- ${label}: ${inlineText(reason)}`);
  const omitted = reasons.length - lines.length;
  return omitted > 0 ? [...lines, `- (cut) ${omitted} more not shown.`] : lines;
}

export function reviewerBadge(provenance: string): string {
  if (provenance === CODEX_FALLBACK_PROVENANCE) return " (Codex)";
  if (provenance.startsWith("carried-forward:")) return " (carried-forward)";
  return "";
}

export function formatFindingLine(
  finding: ReducedPipelineVerdicts["findingsSummary"][number],
): string {
  const fix = finding.action ? `; *Fix:* ${inlineText(finding.action)}` : "";
  return `- [${inlineText(finding.severity)}] ${inlineText(finding.path)}:${String(finding.line)} ${inlineText(finding.message)}${fix}`;
}

/** One line per finding, then how many the summary left out. */
export function buildFindingLines(
  reduced: ReducedPipelineVerdicts,
): readonly string[] {
  const findings = reduced.findingsSummary;
  const omittedFindings =
    Number(reduced.codeFindingsCount ?? 0) +
    Number(reduced.securityFindingsCount ?? 0) -
    findings.length;
  return [
    ...findings.map(formatFindingLine),
    ...(omittedFindings > 0
      ? [`- (cut) ${omittedFindings} more finding(s) not shown.`]
      : []),
  ];
}

export function formatOverlapLine(match: OverlapItem): string {
  const files = Array.isArray(match?.overlappingFiles)
    ? match.overlappingFiles.map(String).join(", ")
    : "";
  return `- Overlap with PR #${String(match?.prNumber ?? "?")}: ${inlineText(files)}`;
}

export function buildPolicyReasonLines(
  reduced: ReducedPipelineVerdicts,
): string[] {
  return [
    ...reasonLines("Failure", reduced.failureReasons),
    ...reasonLines("Hold", reduced.holdReasons),
    ...reasonLines("Degraded", reduced.degradedReasons),
    ...reasonLines("Advisory", reduced.advisoryReasons),
  ];
}

function appendArtifactSection(
  lines: string[],
  title: string,
  items: readonly string[],
): void {
  if (items.length === 0) return;
  lines.push("", `### ${title}`, "", ...items);
}

/**
 * Render the full Markdown report written to the `pr-review-verdict` PR
 * artifact. Never includes raw HTML sticky-comment markers.
 */
export function renderVerdictArtifact(params: {
  readonly reduced: ReducedPipelineVerdicts;
  readonly headSha: string;
  readonly ctx: NormalizedCommentContext;
  readonly judgeProvenance?: StickyJudgeProvenance | undefined;
}): string {
  const { reduced, headSha, ctx, judgeProvenance } = params;
  const shortSha = headSha ? ` (\`${formatShortSha(headSha)}\`)` : "";
  const lines: string[] = [
    `## ${sanitizeInlineText(headingForOutcome(reduced))}${shortSha}`,
    "",
    "| Dimension | Value |",
    "| --- | --- |",
    `| Pipeline outcome | \`${sanitizeInlineText(reduced.pipelineOutcome)}\` |`,
    `| Code review | \`${sanitizeInlineText(reduced.codeVerdict)}\`${reviewerBadge(reduced.codeProvenance)} (${String(reduced.codeFindingsCount ?? 0)} finding(s)) |`,
    `| Security review | \`${sanitizeInlineText(reduced.securityVerdict)}\`${reviewerBadge(reduced.securityProvenance)} (${String(reduced.securityFindingsCount ?? 0)} finding(s)) |`,
    `| Spec verify | \`${sanitizeInlineText(reduced.specStatus)}\` |`,
    `| Merge risk | \`${sanitizeInlineText(ctx.riskTier)}\` (${sanitizeInlineText(ctx.riskScore)}) |`,
    `| Partitions | \`${sanitizeInlineText(ctx.partitionCount)}\` (${sanitizeInlineText(ctx.coverageMode)}) |`,
  ];

  if (judgeProvenance !== undefined) {
    appendArtifactSection(lines, "Judge Provenance", [
      `- Model: \`${sanitizeInlineText(judgeProvenance.resolvedModelId)}\``,
      `- Catalog SHA: \`${formatShortSha(judgeProvenance.catalogSha)}\``,
      `- Rubric hash: \`${formatShortSha(judgeProvenance.rubricHash)}\``,
    ]);
  }

  appendArtifactSection(lines, "Policy Notes", buildPolicyReasonLines(reduced));
  appendArtifactSection(
    lines,
    "High-Risk Files",
    ctx.highRiskFiles.map((filePath) => `- ${inlineText(filePath)}`),
  );
  appendArtifactSection(
    lines,
    "Open PR Overlaps",
    ctx.overlaps.map(formatOverlapLine),
  );

  appendArtifactSection(lines, "Findings", buildFindingLines(reduced));

  return `${normalizeEmDashes(neutralizeMentions(neutralizeHtmlComments(lines.join("\n"))))}\n`;
}
