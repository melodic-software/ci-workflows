import {
  buildReviewNonPassStateArtifactName,
  isDependabotCarryForwardDisallowed,
  type ReducedPipelineVerdicts,
} from "#automation-core";
import { unseenRefusal } from "#automation-core/capabilities/pull-request-review";
import {
  renderPrVerdictComment,
  type StickyJudgeProvenance,
  sanitizeJudgeProvenance,
} from "#automation-core/presentation";

import { asRecord } from "./auto-merge-snapshot.ts";
import { readTrimmedString, writeTextFile } from "./payload.ts";
import { readPartitionSummary } from "./pr-verdict-artifacts.ts";
import {
  buildFindingLines,
  buildHoldReleaseLines,
  buildOutageLines,
  buildPolicyReasonLines,
  buildUnseenFileLines,
  codexAdvisorySummary,
  formatFindingLine,
  formatOverlapLine,
  type HoldContext,
  headingForOutcome,
  inlineText,
  type NormalizedCommentContext,
  type OverlapItem,
  offersRelease,
  renderVerdictArtifact,
  reviewerBadge,
} from "./pr-verdict-report.ts";

export { headingForOutcome, inlineText };

const BLOCKING_SEVERITIES = new Set(["error", "critical", "high"]);
const MAX_WARNING_LINES = 10;
const MAX_UNSEEN_FILE_LINES = 10;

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
  return [
    ...ctx.highRiskFiles.map((filePath) => `- High-risk file: ${inlineText(filePath)}`),
    ...ctx.overlaps.map(formatOverlapLine),
    ...buildFindingLines(reduced),
    ...ctx.unseenFileLines,
  ];
}

function buildArtifactPointerParts(
  reduced: ReducedPipelineVerdicts,
  ctx: NormalizedCommentContext,
  listedCount: number,
): string[] {
  const totalFindings = Math.max(
    reduced.findingsSummary.length,
    Number(reduced.codeFindingsCount ?? 0) + Number(reduced.securityFindingsCount ?? 0),
  );
  const unlistedFindings = Math.max(0, totalFindings - listedCount);
  const parts: string[] = [];
  if (unlistedFindings > 0) {
    parts.push(`${unlistedFindings} more finding(s)`);
  }
  const unlistedUnseenFiles = ctx.unseenFileLines.length - MAX_UNSEEN_FILE_LINES;
  if (unlistedUnseenFiles > 0) {
    parts.push(`${unlistedUnseenFiles} more file(s) not shown in full`);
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
  const warnings = reduced.findingsSummary
    .filter((f) => String(f.severity ?? "").toLowerCase() === "warning")
    .slice(0, MAX_WARNING_LINES);
  const listedFindings = [...blockingFindings, ...warnings];
  const pointerParts = buildArtifactPointerParts(reduced, ctx, listedFindings.length);
  return [
    ...listedFindings.map(formatFindingLine),
    ...ctx.unseenFileLines.slice(0, MAX_UNSEEN_FILE_LINES),
    ...(pointerParts.length > 0
      ? [`- Full report in the \`pr-review-verdict\` PR artifact (${pointerParts.join(", ")}).`]
      : []),
  ];
}

function normalizeCommentContext(
  payload: Readonly<Record<string, unknown>>,
): NormalizedCommentContext {
  const ctx = asRecord(payload.commentContext) ?? {};
  const summary = readPartitionSummary(payload);
  const dependabot = isDependabotCarryForwardDisallowed(String(payload.dependabotTier ?? ""));
  return {
    unseenFileLines: buildUnseenFileLines(summary),
    coverageBlocked: !dependabot && Boolean(unseenRefusal(summary.unseen_files)),
    highRiskFiles: Array.isArray(ctx.highRiskFiles) ? ctx.highRiskFiles.map(String) : [],
    overlaps: parseOverlapMatches(ctx.overlapFindings),
    partitionCount: String(ctx.partitionCount || "1"),
    coverageMode: String(ctx.coverageMode || "full"),
    riskTier: String(ctx.riskTier || payload.mergeRiskTier || "unknown"),
    riskScore: String(ctx.riskScore || "0"),
  };
}

export function verdictCommentMeta(
  verdict: Readonly<
    Partial<
      Record<
        | "codeVerdict"
        | "codexAdvisory"
        | "codeFindingsCount"
        | "codeProvenance"
        | "securityVerdict"
        | "securityFindingsCount"
        | "securityProvenance"
        | "waiting",
        unknown
      >
    >
  >,
  sha: string,
  outcome: string,
): Readonly<Record<string, string>> {
  const advisory = asRecord(verdict.codexAdvisory);
  const waiting = asRecord(verdict.waiting);
  const resetsAt = waiting?.resetsAt;
  return {
    sha: sha || "unknown",
    outcome,
    code: String(verdict.codeVerdict || "unknown"),
    code_findings: String(verdict.codeFindingsCount ?? "unknown"),
    code_provenance: String(verdict.codeProvenance || "none"),
    security: String(verdict.securityVerdict || "unknown"),
    security_findings: String(verdict.securityFindingsCount ?? "unknown"),
    security_provenance: String(verdict.securityProvenance || "none"),
    ...(resetsAt ? { resets_at: String(resetsAt) } : {}),
    ...(waiting ? { needs_approval: String(waiting.needsApproval) } : {}),
    ...(advisory?.code ? { codex_advisory_code: String(advisory.code) } : {}),
    ...(advisory?.security ? { codex_advisory_security: String(advisory.security) } : {}),
  };
}

function runUrl(payload: Readonly<Record<string, unknown>>): string {
  const server = process.env.GITHUB_SERVER_URL || "https://github.com";
  return `${server}/${payload.repository}/actions/runs/${Number(payload.runId)}`;
}

function approvalLink(payload: Readonly<Record<string, unknown>>): string | undefined {
  const environment = readTrimmedString(payload.approvalEnvironment);
  return environment ? `[\`${environment}\` request](${runUrl(payload)})` : undefined;
}

function fullReviewLink(payload: Readonly<Record<string, unknown>>): string {
  const run = Number(payload.runId);
  const attempt = Number(payload.runAttempt ?? 1);
  const artifact = buildReviewNonPassStateArtifactName(Number(payload.prNumber), run, attempt);
  const url = `${runUrl(payload)}/attempts/${attempt}`;
  return `- This summary may shorten findings or show only their count. A release covers the [whole review](${url}) in \`${artifact}\`.`;
}

function releaseMeta(
  reduced: ReducedPipelineVerdicts,
  isOffered: boolean,
): Readonly<Record<string, string>> {
  if (isOffered) return { release: "offered" };
  const isAccepted = reduced.releasedByLabelRemoval && reduced.pipelineOutcome !== "hold";
  return isAccepted ? { release: "accepted" } : {};
}

function renderStickyCommentBody(options: {
  reduced: ReducedPipelineVerdicts;
  headSha: string;
  ctx: NormalizedCommentContext;
  judgeProvenance: StickyJudgeProvenance | undefined;
  hasArtifactOutput: boolean;
  proof: Readonly<Record<string, string>>;
  hold: HoldContext;
}): string {
  const { reduced, headSha, ctx, judgeProvenance, hasArtifactOutput, hold } = options;
  const stages = [
    `code=${reduced.codeVerdict}${reviewerBadge(reduced.codeProvenance)}`,
    `security=${reduced.securityVerdict}${reviewerBadge(reduced.securityProvenance)}`,
    `spec=${reduced.specStatus}`,
    `risk=${ctx.riskTier}(${ctx.riskScore})`,
    `partitions=${ctx.partitionCount}(${ctx.coverageMode})`,
    ...codexAdvisorySummary(reduced.codexAdvisory),
  ].join(" | ");
  const detailLines = [
    ...buildPolicyReasonLines(reduced),
    ...buildHoldReleaseLines(reduced, headSha, hold),
    ...(hasArtifactOutput ? buildStickyDetailLines(reduced, ctx) : buildDetailLines(reduced, ctx)),
  ];
  return renderPrVerdictComment({
    heading: headingForOutcome(reduced),
    outcome: reduced.pipelineOutcome,
    meta: {
      ...verdictCommentMeta(reduced, headSha, reduced.pipelineOutcome),
      ...options.proof,
      ...releaseMeta(reduced, offersRelease(reduced, headSha, hold)),
    },
    ...(headSha === "" ? {} : { sha: headSha }),
    summary: [...buildOutageLines(reduced, hold.approval), stages].join("\n"),
    ...(judgeProvenance === undefined ? {} : { judgeProvenance }),
    ...(detailLines.length > 0
      ? { detailsSummary: "Details", detailsBody: detailLines.join("\n") }
      : {}),
  });
}

export function renderVerdictCommentIfRequested(
  payload: Readonly<Record<string, unknown>>,
  reduced: ReducedPipelineVerdicts,
  headSha: string,
  proof: Readonly<Record<string, string>> = {},
): boolean {
  const commentOutFile = readTrimmedString(payload.commentOutFile);
  const artifactsDisabled =
    Boolean(payload.artifactsDisabled) || process.env.GH_ARTIFACTS_DISABLED === "true";
  const artifactOutFile = artifactsDisabled ? "" : readTrimmedString(payload.artifactOutFile);
  if (commentOutFile === "" && artifactOutFile === "") return false;

  const ctx = normalizeCommentContext(payload);
  const judgeProvenance = sanitizeJudgeProvenance(reduced.judgeProvenance);
  const hold = {
    fullReview: proof.review ? fullReviewLink(payload) : undefined,
    coverageBlocked: ctx.coverageBlocked,
    approval: approvalLink(payload),
  };

  if (commentOutFile !== "") {
    writeTextFile(
      commentOutFile,
      renderStickyCommentBody({
        proof,
        hold,
        reduced,
        headSha,
        ctx,
        judgeProvenance,
        hasArtifactOutput: artifactOutFile !== "",
      }),
    );
  }

  if (artifactOutFile !== "") {
    writeTextFile(
      artifactOutFile,
      renderVerdictArtifact({
        reduced,
        headSha,
        ctx,
        approval: hold.approval,
        ...(judgeProvenance === undefined ? {} : { judgeProvenance }),
      }),
    );
  }
  return commentOutFile !== "" && offersRelease(reduced, headSha, hold);
}
