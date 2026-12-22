/**
 * Sticky PR verdict comment and full `pr-review-verdict` PR artifact builders
 * used by `reduce-pr-verdicts`, avoiding separate payload/render cold starts.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  CODEX_FALLBACK_PROVENANCE,
  type ReducedPipelineVerdicts,
} from "#automation-core";
import {
  formatShortSha,
  neutralizeHtmlComments,
  neutralizeMentions,
  normalizeEmDashes,
  renderPrVerdictComment,
  type StickyJudgeProvenance,
  sanitizeInlineText,
  sanitizeJudgeProvenance,
  stripBiDiControlChars,
} from "#automation-core/presentation";
import { redactSensitiveTokens } from "#automation-core/runtime";

const MAX_REASONS = 20;
const BLOCKING_SEVERITIES = new Set(["error", "critical", "high"]);

interface OverlapItem {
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

interface NormalizedCommentContext {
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
  if (rec.specStatus === "hold" || rec.verifyHold === true) {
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

function reviewerBadge(provenance: string): string {
  if (provenance === CODEX_FALLBACK_PROVENANCE) return " (Codex)";
  if (provenance.startsWith("carried-forward:")) return " (carried-forward)";
  return "";
}

function parseOverlapMatches(raw: unknown): readonly OverlapItem[] {
  if (Array.isArray(raw)) return raw as readonly OverlapItem[];
  if (raw && typeof raw === "object" && "matches" in raw) {
    const matches = (raw as { readonly matches?: unknown }).matches;
    if (Array.isArray(matches)) return matches as readonly OverlapItem[];
  }
  return [];
}

function formatFindingLine(
  finding: ReducedPipelineVerdicts["findingsSummary"][number],
): string {
  const fix = finding.action ? `; *Fix:* ${inlineText(finding.action)}` : "";
  return `- [${inlineText(finding.severity)}] ${inlineText(finding.path)}:${String(finding.line)} ${inlineText(finding.message)}${fix}`;
}

function formatOverlapLine(match: OverlapItem): string {
  const files = Array.isArray(match?.overlappingFiles)
    ? match.overlappingFiles.map(String).join(", ")
    : "";
  return `- Overlap with PR #${String(match?.prNumber ?? "?")}: ${inlineText(files)}`;
}

function buildPolicyReasonLines(reduced: ReducedPipelineVerdicts): string[] {
  return [
    ...reasonLines("Failure", reduced.failureReasons),
    ...reasonLines("Hold", reduced.holdReasons),
    ...reasonLines("Degraded", reduced.degradedReasons),
    ...reasonLines("Advisory", reduced.advisoryReasons),
  ];
}

function buildDetailLines(
  reduced: ReducedPipelineVerdicts,
  ctx: NormalizedCommentContext,
): readonly string[] {
  const findings = reduced.findingsSummary;
  const omittedFindings =
    Number(reduced.codeFindingsCount ?? 0) +
    Number(reduced.securityFindingsCount ?? 0) -
    findings.length;
  return [
    ...buildPolicyReasonLines(reduced),
    ...ctx.highRiskFiles.map(
      (filePath) => `- High-risk file: ${inlineText(filePath)}`,
    ),
    ...ctx.overlaps.map(formatOverlapLine),
    ...findings.map(formatFindingLine),
    ...(omittedFindings > 0
      ? [`- (cut) ${omittedFindings} more finding(s) not shown.`]
      : []),
  ];
}

function buildArtifactPointerParts(
  reduced: ReducedPipelineVerdicts,
  ctx: NormalizedCommentContext,
  blockingCount: number,
): string[] {
  const totalFindings = Math.max(
    reduced.findingsSummary.length,
    Number(reduced.codeFindingsCount ?? 0) +
      Number(reduced.securityFindingsCount ?? 0),
  );
  const nonBlockingFindings = Math.max(0, totalFindings - blockingCount);
  const parts: string[] = [];
  if (nonBlockingFindings > 0) {
    parts.push(`${nonBlockingFindings} non-blocking finding(s)`);
  }
  if (ctx.highRiskFiles.length > 0) {
    parts.push(`${ctx.highRiskFiles.length} high-risk file(s)`);
  }
  if (ctx.overlaps.length > 0) {
    parts.push(`${ctx.overlaps.length} overlap(s)`);
  }
  return parts;
}

function buildStickyDetailLines(
  reduced: ReducedPipelineVerdicts,
  ctx: NormalizedCommentContext,
): readonly string[] {
  const blockingFindings = reduced.findingsSummary.filter((f) =>
    BLOCKING_SEVERITIES.has(String(f.severity ?? "").toLowerCase()),
  );
  const pointerParts = buildArtifactPointerParts(
    reduced,
    ctx,
    blockingFindings.length,
  );
  return [
    ...buildPolicyReasonLines(reduced),
    ...blockingFindings.map(formatFindingLine),
    ...(pointerParts.length > 0
      ? [
          `- Full report in the \`pr-review-verdict\` PR artifact (${pointerParts.join(", ")}).`,
        ]
      : []),
  ];
}

function normalizeCommentContext(
  payload: Readonly<Record<string, unknown>>,
): NormalizedCommentContext {
  const ctx =
    payload.commentContext &&
    typeof payload.commentContext === "object" &&
    !Array.isArray(payload.commentContext)
      ? (payload.commentContext as Readonly<Record<string, unknown>>)
      : {};
  return {
    highRiskFiles: Array.isArray(ctx.highRiskFiles)
      ? ctx.highRiskFiles.map(String)
      : [],
    overlaps: parseOverlapMatches(ctx.overlapFindings),
    partitionCount: String(ctx.partitionCount || "1"),
    coverageMode: String(ctx.coverageMode || "full"),
    riskTier: String(ctx.riskTier || payload.mergeRiskTier || "unknown"),
    riskScore: String(ctx.riskScore || "0"),
  };
}

function buildVerdictMeta(
  reduced: ReducedPipelineVerdicts,
  headSha: string,
): Readonly<Record<string, string>> {
  return {
    sha: headSha || "unknown",
    outcome: reduced.pipelineOutcome,
    code: reduced.codeVerdict || "unknown",
    code_findings: String(reduced.codeFindingsCount ?? "unknown"),
    code_provenance: reduced.codeProvenance || "none",
    security: reduced.securityVerdict || "unknown",
    security_findings: String(reduced.securityFindingsCount ?? "unknown"),
    security_provenance: reduced.securityProvenance || "none",
  };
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

  const findings = reduced.findingsSummary;
  const omittedFindings =
    Number(reduced.codeFindingsCount ?? 0) +
    Number(reduced.securityFindingsCount ?? 0) -
    findings.length;
  appendArtifactSection(lines, "Findings", [
    ...findings.map(formatFindingLine),
    ...(omittedFindings > 0
      ? [`- (cut) ${omittedFindings} more finding(s) not shown.`]
      : []),
  ]);

  return `${normalizeEmDashes(neutralizeMentions(neutralizeHtmlComments(lines.join("\n"))))}\n`;
}

function readTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function writeUtf8File(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function renderStickyCommentBody(options: {
  reduced: ReducedPipelineVerdicts;
  headSha: string;
  ctx: NormalizedCommentContext;
  judgeProvenance: StickyJudgeProvenance | undefined;
  hasArtifactOutput: boolean;
}): string {
  const { reduced, headSha, ctx, judgeProvenance, hasArtifactOutput } = options;
  const summary = [
    `code=${reduced.codeVerdict}${reviewerBadge(reduced.codeProvenance)}`,
    `security=${reduced.securityVerdict}${reviewerBadge(reduced.securityProvenance)}`,
    `spec=${reduced.specStatus}`,
    `risk=${ctx.riskTier}(${ctx.riskScore})`,
    `partitions=${ctx.partitionCount}(${ctx.coverageMode})`,
  ].join(" | ");
  const detailLines = hasArtifactOutput
    ? buildStickyDetailLines(reduced, ctx)
    : buildDetailLines(reduced, ctx);
  return renderPrVerdictComment({
    heading: headingForOutcome(reduced),
    outcome: reduced.pipelineOutcome,
    meta: buildVerdictMeta(reduced, headSha),
    ...(headSha !== "" ? { sha: headSha } : {}),
    summary,
    ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
    ...(detailLines.length > 0
      ? { detailsSummary: "Details", detailsBody: detailLines.join("\n") }
      : {}),
  });
}

/**
 * Render and write the sticky PR verdict comment (`payload.commentOutFile`) and
 * full PR artifact report (`payload.artifactOutFile`) when configured.
 */
export function renderVerdictCommentIfRequested(
  payload: Readonly<Record<string, unknown>>,
  reduced: ReducedPipelineVerdicts,
  headSha: string,
): void {
  const commentOutFile = readTrimmedString(payload.commentOutFile);
  const artifactOutFile = readTrimmedString(payload.artifactOutFile);
  if (commentOutFile === "" && artifactOutFile === "") return;

  const ctx = normalizeCommentContext(payload);
  const judgeProvenance = sanitizeJudgeProvenance(reduced.judgeProvenance);

  if (commentOutFile !== "") {
    writeUtf8File(
      commentOutFile,
      renderStickyCommentBody({
        reduced,
        headSha,
        ctx,
        judgeProvenance,
        hasArtifactOutput: artifactOutFile !== "",
      }),
    );
  }

  if (artifactOutFile !== "") {
    writeUtf8File(
      artifactOutFile,
      renderVerdictArtifact({
        reduced,
        headSha,
        ctx,
        ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
      }),
    );
  }
}
