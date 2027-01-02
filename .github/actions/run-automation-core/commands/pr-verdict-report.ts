import {
  AUTOMATION_OFF_DETERMINISTIC_PROVENANCE,
  CODEX_FALLBACK_PROVENANCE,
  DEGRADED_DETERMINISTIC_PROVENANCE,
  describeCauses,
  describeOutage,
  GITHUB_THREAD_ADDRESS,
  LOCAL_REVIEW,
  MERGE_ON_REQUEST,
  NOT_REVIEWED,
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

import { asksOwner } from "../../_review-verdict/pass-file.mjs";

const MAX_REASONS = 20;
const INCOMPLETE_PROVENANCES = new Set<unknown>([
  AUTOMATION_OFF_DETERMINISTIC_PROVENANCE,
  DEGRADED_DETERMINISTIC_PROVENANCE,
]);
const LOCAL_REVIEW_LINE =
  "- Next step: this does not block the merge. An agent reviews the diff locally before it merges this pull request.";

const HOLD_RELEASE_LINE =
  "- Review the hold and push any needed changes. A newer commit that passes removes the hold label.";
const NOT_RELEASABLE_LINE =
  "- This review cannot be released. Remove `needs-human` to start a new one. If that one cannot be released either, review the change by hand or open a new pull request from a new branch.";
const START_BY_HAND_LINE =
  "- This review cannot be released. To start a new one, run the workflow `On Pull Request Review` by hand for this pull request. A review started that way can pass, but it cannot be released either; for that, push a new commit. If the review of that commit cannot be released, open a new pull request from a new branch.";

export interface OverlapItem {
  readonly prNumber?: unknown;
  readonly overlappingFiles?: readonly unknown[];
}

export interface VerdictHeadingInput {
  readonly pipelineOutcome?: string;
  readonly specStatus?: string;
  readonly verifyHold?: boolean;
  readonly codeProvenance?: unknown;
  readonly securityProvenance?: unknown;
  readonly failureReasons?: readonly unknown[];
  readonly holdReasons?: readonly unknown[];
  readonly degradedReasons?: readonly unknown[];
  readonly advisoryReasons?: readonly unknown[];
  readonly findingsSummary?: readonly unknown[];
  readonly codeFindingsCount?: unknown;
  readonly securityFindingsCount?: unknown;
}

interface UnseenFile {
  readonly filename?: unknown;
  readonly reason?: unknown;
}

export interface NormalizedCommentContext {
  readonly unseenFileLines: readonly string[];
  readonly coverageBlocked: boolean;
  readonly highRiskFiles: readonly string[];
  readonly overlaps: readonly OverlapItem[];
  readonly partitionCount: string;
  readonly coverageMode: string;
  readonly riskTier: string;
  readonly riskScore: string;
}

const ADDRESS_IN_TEXT = new RegExp(`(${GITHUB_THREAD_ADDRESS})`, "u");

function escapeMarkdown(text: string): string {
  return text
    .replaceAll("`", "'")
    .replaceAll("<", "&lt;")
    .replaceAll("#", "&#35;")
    .replaceAll("[", "&#91;")
    .replaceAll("]", "&#93;")
    .replaceAll(/[\\*_]/gu, "\\$&");
}

export function inlineText(value: unknown): string {
  const text = String(value ?? "");
  return redactSensitiveTokens(stripBiDiControlChars(text).replaceAll(/\s+/gu, " "))
    .split(ADDRESS_IN_TEXT)
    .map((part, index) => (index % 2 === 1 ? part : escapeMarkdown(part)))
    .join("");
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

function incompleteStages(rec: VerdictHeadingInput): readonly string[] {
  return [
    ...(INCOMPLETE_PROVENANCES.has(rec.codeProvenance) ? ["Code"] : []),
    ...(INCOMPLETE_PROVENANCES.has(rec.securityProvenance) ? ["Security"] : []),
  ];
}

export function headingForOutcome(input: VerdictHeadingInput | string): string {
  const rec: VerdictHeadingInput = typeof input === "string" ? { pipelineOutcome: input } : input;
  const outcome = String(rec.pipelineOutcome ?? "fail");
  if (outcome === "hold") return "Pull Request Review On Hold";
  if (outcome === "waiting") return "Pull Request NOT Reviewed: AI Review Is Down";
  if (outcome !== "pass") return "Pull Request Review Failed";
  const incomplete = incompleteStages(rec);
  if (incomplete.length > 0) return `${incomplete.join(" and ")} Review Did Not Complete`;
  if (rec.specStatus === "hold" || rec.verifyHold) {
    return "Pull Request Review Passed (Spec Hold)";
  }
  return hasPassWarnings(rec)
    ? "Pull Request Review Passed with Warnings"
    : "Pull Request Review Passed";
}

function reasonLines(label: string, reasons: readonly string[]): string[] {
  const lines = reasons.slice(0, MAX_REASONS).map((reason) => `- ${label}: ${inlineText(reason)}`);
  const omitted = reasons.length - lines.length;
  return omitted > 0 ? [...lines, `- (cut) ${omitted} more not shown.`] : lines;
}

export function reviewerBadge(provenance: string): string {
  if (provenance === CODEX_FALLBACK_PROVENANCE) return " (Codex)";
  if (provenance.startsWith("carried-forward:")) return " (carried-forward)";
  return "";
}

export function codexAdvisorySummary(advisory: ReducedPipelineVerdicts["codexAdvisory"]): string[] {
  if (!advisory) return [];
  const lanes = Object.entries(advisory).map(
    ([lane, status]) => `${lane} ${status === "unresolved" ? "has unresolved findings" : "clean"}`,
  );
  return [`Codex advisory (non-blocking) · ${lanes.join(", ")}`];
}

export function formatFindingLine(
  finding: ReducedPipelineVerdicts["findingsSummary"][number],
): string {
  const fix = finding.action ? `; *Fix:* ${inlineText(finding.action)}` : "";
  return `- [${inlineText(finding.severity)}] ${inlineText(finding.path)}:${String(finding.line)} ${inlineText(finding.message)}${fix}`;
}

export function buildFindingLines(reduced: ReducedPipelineVerdicts): readonly string[] {
  const findings = reduced.findingsSummary;
  const omittedFindings =
    Number(reduced.codeFindingsCount ?? 0) +
    Number(reduced.securityFindingsCount ?? 0) -
    findings.length;
  return [
    ...findings.map(formatFindingLine),
    ...(omittedFindings > 0 ? [`- (cut) ${omittedFindings} more finding(s) not shown.`] : []),
  ];
}

export function formatOverlapLine(match: OverlapItem): string {
  const files = Array.isArray(match?.overlappingFiles)
    ? match.overlappingFiles.map(String).join(", ")
    : "";
  return `- Overlap with PR #${String(match?.prNumber ?? "?")}: ${inlineText(files)}`;
}

const formatUnseenFileLine = ({ filename, reason }: UnseenFile): string =>
  `- Not shown to a reviewer in full: ${inlineText(filename)} (${inlineText(reason)})`;

export function buildUnseenFileLines({
  partitions,
  unseen_files: unseenFiles,
}: Readonly<Record<string, unknown>>): readonly string[] {
  if (Array.isArray(unseenFiles)) return unseenFiles.map(formatUnseenFileLine);
  return Array.isArray(partitions) && partitions.length > 0
    ? ["- This run has no list of the files that no reviewer was shown in full."]
    : [];
}

/** What the author does while the reviewers are down. */
export function buildOutageLines(
  { pipelineOutcome, waiting }: ReducedPipelineVerdicts,
  approval?: string,
): readonly string[] {
  if (pipelineOutcome !== "waiting" || !waiting) return [];
  const sensitive = approval
    ? `the owner approves the waiting ${approval}, or the security review passes`
    : "the security review passes";
  return [
    `**${NOT_REVIEWED}: ${describeOutage(waiting)}** (${describeCauses(waiting)}). Not finished: ${waiting.stages.join(", ")}.`,
    "",
    `1. ${LOCAL_REVIEW}`,
    waiting.needsApproval
      ? `2. This change is security-sensitive, so it can merge only after ${sensitive}.${approval ? " If the owner knows that the security review did not run and still tells an agent to merge this pull request, the agent gives that approval for the owner and says so in a comment." : ""}`
      : "2. Then start the merge yourself. If the status asks you to turn off auto-merge, do that first and re-run its job. If it waits for approval, the owner must approve first. " +
        MERGE_ON_REQUEST,
    "3. A pull request that is still open when the reviewers are back is reviewed automatically.",
    "",
  ];
}

export function buildPolicyReasonLines(reduced: ReducedPipelineVerdicts): string[] {
  return [
    ...reasonLines("Failure", reduced.failureReasons),
    ...reasonLines("Hold", reduced.holdReasons),
    ...reasonLines("Degraded", reduced.degradedReasons),
    ...(reduced.pipelineOutcome === "pass" && incompleteStages(reduced).length > 0
      ? [LOCAL_REVIEW_LINE]
      : []),
    ...reasonLines("Advisory", reduced.advisoryReasons),
  ];
}

const isReleasable = (reduced: ReducedPipelineVerdicts, headSha: string): boolean =>
  reduced.pipelineOutcome === "hold" &&
  !reduced.releaseBlocked &&
  Boolean(reduced.mergeRiskHold) &&
  headSha !== "" &&
  reduced.securityVerdict !== "hold";

export interface HoldContext {
  readonly fullReview?: string | undefined;
  readonly coverageBlocked?: boolean | undefined;
  readonly approval?: string | undefined;
  readonly approvingReview?: boolean | undefined;
}

/** Whether the hold comment tells the owner how to release this commit. */
export function offersRelease(
  reduced: ReducedPipelineVerdicts,
  headSha: string,
  { fullReview, coverageBlocked = false }: HoldContext = {},
): boolean {
  if (!isReleasable(reduced, headSha)) return false;
  return (
    !asksOwner(reduced.codeVerdict, reduced.securityVerdict) ||
    (Boolean(fullReview) && !coverageBlocked)
  );
}

export function buildHoldReleaseLines(
  reduced: ReducedPipelineVerdicts,
  headSha: string,
  context: HoldContext = {},
): readonly string[] {
  if (reduced.pipelineOutcome !== "hold") return [];
  const { fullReview, coverageBlocked, approval, approvingReview = false } = context;
  const isOffered = offersRelease(reduced, headSha, context);
  const hasNoLabel = approvingReview || Boolean(approval);
  const answer = approvingReview
    ? "approves the pull request. To have it changed, the owner requests changes and says what to change. A newer commit gets a new review"
    : approval
      ? `approves the waiting ${approval}. A newer commit gets a new review`
      : "removes the `needs-human` label";
  const release = `- To release commit \`${formatShortSha(headSha)}\`, the owner ${answer}.`;
  if (coverageBlocked) {
    return [
      "- Split the change and push again so reviewers can see every required file in full. Move files that cannot be shown in full to a separate pull request for review by hand.",
      ...(isOffered ? [release] : []),
    ];
  }
  if (!isOffered) {
    if (hasNoLabel) return [START_BY_HAND_LINE];
    return [isReleasable(reduced, headSha) ? NOT_RELEASABLE_LINE : HOLD_RELEASE_LINE];
  }
  if (fullReview) return [fullReview, release];
  return hasNoLabel ? [release] : [HOLD_RELEASE_LINE, release];
}

function appendArtifactSection(lines: string[], title: string, items: readonly string[]): void {
  if (items.length === 0) return;
  lines.push("", `### ${title}`, "", ...items);
}

export function renderVerdictArtifact(params: {
  readonly reduced: ReducedPipelineVerdicts;
  readonly headSha: string;
  readonly ctx: NormalizedCommentContext;
  readonly judgeProvenance?: StickyJudgeProvenance | undefined;
  readonly approval?: string | undefined;
}): string {
  const { reduced, headSha, ctx, judgeProvenance, approval } = params;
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

  lines.push(
    ...codexAdvisorySummary(reduced.codexAdvisory).map((line) => `| Advisory | ${line} |`),
  );
  if (judgeProvenance !== undefined) {
    appendArtifactSection(lines, "Judge Provenance", [
      `- Model: \`${sanitizeInlineText(judgeProvenance.resolvedModelId)}\``,
      `- Catalog SHA: \`${formatShortSha(judgeProvenance.catalogSha)}\``,
      `- Rubric hash: \`${formatShortSha(judgeProvenance.rubricHash)}\``,
    ]);
  }

  appendArtifactSection(lines, "Not Reviewed", buildOutageLines(reduced, approval));
  appendArtifactSection(lines, "Policy Notes", buildPolicyReasonLines(reduced));
  appendArtifactSection(
    lines,
    "High-Risk Files",
    ctx.highRiskFiles.map((filePath) => `- ${inlineText(filePath)}`),
  );
  appendArtifactSection(lines, "Files Not Shown in Full", ctx.unseenFileLines);
  appendArtifactSection(lines, "Open PR Overlaps", ctx.overlaps.map(formatOverlapLine));

  appendArtifactSection(lines, "Findings", buildFindingLines(reduced));

  return `${normalizeEmDashes(neutralizeMentions(neutralizeHtmlComments(lines.join("\n"))))}\n`;
}
