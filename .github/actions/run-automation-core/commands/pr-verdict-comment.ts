/**
 * Sticky PR verdict comment and full `pr-review-verdict` PR artifact writer
 * used by `reduce-pr-verdicts`, avoiding separate payload/render cold starts.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { ReducedPipelineVerdicts } from "#automation-core";
import {
  renderPrVerdictComment,
  type StickyJudgeProvenance,
  sanitizeJudgeProvenance,
} from "#automation-core/presentation";
import {
  buildPolicyReasonLines,
  formatFindingLine,
  formatOverlapLine,
  headingForOutcome,
  inlineText,
  type NormalizedCommentContext,
  type OverlapItem,
  renderVerdictArtifact,
  reviewerBadge,
  type VerdictHeadingInput,
} from "./pr-verdict-report.ts";

export {
  headingForOutcome,
  inlineText,
  renderVerdictArtifact,
  type VerdictHeadingInput,
};

const BLOCKING_SEVERITIES = new Set(["error", "critical", "high"]);

function parseOverlapMatches(raw: unknown): readonly OverlapItem[] {
  if (Array.isArray(raw)) return raw as readonly OverlapItem[];
  if (raw && typeof raw === "object" && "matches" in raw) {
    const matches = (raw as { readonly matches?: unknown }).matches;
    if (Array.isArray(matches)) return matches as readonly OverlapItem[];
  }
  return [];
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
 * full PR artifact report (`payload.artifactOutFile`) when configured and
 * PR artifact publication is enabled (`GH_ARTIFACTS_DISABLED !== "true"`).
 */
export function renderVerdictCommentIfRequested(
  payload: Readonly<Record<string, unknown>>,
  reduced: ReducedPipelineVerdicts,
  headSha: string,
): void {
  const commentOutFile = readTrimmedString(payload.commentOutFile);
  const artifactsDisabled =
    Boolean(payload.artifactsDisabled) ||
    process.env.GH_ARTIFACTS_DISABLED === "true";
  const artifactOutFile = artifactsDisabled
    ? ""
    : readTrimmedString(payload.artifactOutFile);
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
