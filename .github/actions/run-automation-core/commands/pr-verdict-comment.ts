/**
 * Inline sticky verdict comment builder used by `reduce-pr-verdicts` when
 * `commentOutFile` is configured, avoiding separate payload/render cold starts.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  CODEX_FALLBACK_PROVENANCE,
  type ReducedPipelineVerdicts,
  renderPrVerdictComment,
  sanitizeJudgeProvenance,
  stripBiDiControlChars,
} from "#automation-core";
import { redactSensitiveTokens } from "#automation-core/runtime";

const MAX_REASONS = 20;

interface OverlapItem {
  readonly prNumber?: unknown;
  readonly overlappingFiles?: readonly unknown[];
}

function inlineText(value: unknown): string {
  return redactSensitiveTokens(
    stripBiDiControlChars(String(value ?? "")).replaceAll(/\s+/gu, " "),
  )
    .replaceAll("`", "'")
    .replaceAll("<", "&lt;")
    .replaceAll("[", "&#91;")
    .replaceAll("]", "&#93;")
    .replaceAll(/[\\*_]/gu, "\\$&");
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

function headingForOutcome(outcome: string): string {
  if (outcome === "pass") return "Pull Request Review Passed";
  if (outcome === "hold") return "Pull Request Review On Hold";
  return "Pull Request Review Failed";
}

function buildDetailLines(
  reduced: ReducedPipelineVerdicts,
  highRiskFiles: readonly string[],
  overlaps: readonly OverlapItem[],
): readonly string[] {
  const findings = reduced.findingsSummary;
  const omittedFindings =
    Number(reduced.codeFindingsCount ?? 0) +
    Number(reduced.securityFindingsCount ?? 0) -
    findings.length;
  return [
    ...reasonLines("Failure", reduced.failureReasons),
    ...reasonLines("Hold", reduced.holdReasons),
    ...reasonLines("Degraded", reduced.degradedReasons),
    ...reasonLines("Advisory", reduced.advisoryReasons),
    ...highRiskFiles.map(
      (filePath) => `- High-risk file: ${inlineText(filePath)}`,
    ),
    ...overlaps.map((match) => {
      const files = Array.isArray(match?.overlappingFiles)
        ? match.overlappingFiles.map(String).join(", ")
        : "";
      return `- Overlap with PR #${String(match?.prNumber ?? "?")}: ${inlineText(files)}`;
    }),
    ...findings.map(
      (f) =>
        `- [${inlineText(f.severity)}] ${inlineText(f.path)}:${String(f.line)} ${inlineText(f.message)}${f.action ? `; *Fix:* ${inlineText(f.action)}` : ""}`,
    ),
    ...(omittedFindings > 0
      ? [`- (cut) ${omittedFindings} more finding(s) not shown.`]
      : []),
  ];
}

function normalizeCommentContext(payload: Readonly<Record<string, unknown>>) {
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

/** Render and write the sticky verdict comment when `payload.commentOutFile` is set. */
export function renderVerdictCommentIfRequested(
  payload: Readonly<Record<string, unknown>>,
  reduced: ReducedPipelineVerdicts,
  headSha: string,
): void {
  const outFile =
    typeof payload.commentOutFile === "string"
      ? payload.commentOutFile.trim()
      : "";
  if (outFile === "") return;

  const ctx = normalizeCommentContext(payload);
  const outcome = reduced.pipelineOutcome;
  const summary = [
    `code=${reduced.codeVerdict}${reviewerBadge(reduced.codeProvenance)}`,
    `security=${reduced.securityVerdict}${reviewerBadge(reduced.securityProvenance)}`,
    `spec=${reduced.specStatus}`,
    `risk=${ctx.riskTier}(${ctx.riskScore})`,
    `partitions=${ctx.partitionCount}(${ctx.coverageMode})`,
  ].join(" | ");
  const detailLines = buildDetailLines(
    reduced,
    ctx.highRiskFiles,
    ctx.overlaps,
  );
  const judgeProvenance = sanitizeJudgeProvenance(reduced.judgeProvenance);
  const body = renderPrVerdictComment({
    heading: headingForOutcome(outcome),
    outcome,
    meta: buildVerdictMeta(reduced, headSha),
    ...(headSha !== "" ? { sha: headSha } : {}),
    summary,
    ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
    ...(detailLines.length > 0
      ? { detailsSummary: "Details", detailsBody: detailLines.join("\n") }
      : {}),
  });

  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, body, "utf8");
}
