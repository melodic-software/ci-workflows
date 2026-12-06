/**
 * `$GITHUB_STEP_SUMMARY` and PR sticky comment Markdown renderer backend.
 * Produces structured human-readable tables, severity badges, and collapsible
 * `<details>` sections without workflow annotations as machine IPC.
 */

import { appendFileSync } from "node:fs";
import {
  escapeMarkdownTableCell as escapeCell,
  renderStageStepSummary,
} from "../../shared/step-summary-format.ts";
import type { PrVerdict, StackFrontierVerdict } from "../../shared/types.ts";

export { renderStageStepSummary };

export const PR_VERDICT_COMMENT_MARKER = "<!-- factory-pr-pipeline-verdict -->";
export const UNBLOCK_STICKY_COMMENT_MARKER =
  "<!-- factory-pr-pipeline-unblock -->";

const UNBLOCK_HISTORY_START = "<!-- factory-unblock-history:start -->";
const UNBLOCK_HISTORY_END = "<!-- factory-unblock-history:end -->";
const UNBLOCK_ROUND_MARKER_RE =
  /<!--\s*factory-unblock-round:\s*(\d+)\s+head=([0-9a-f]{40})\s*-->/giu;
const MAX_COMMENT_LENGTH = 60000;

function sanitizeInlineCommentText(value: unknown): string {
  return String(value ?? "")
    .replaceAll(/[\r\n]+/gu, " ")
    .replaceAll("`", "'")
    .replaceAll(/@([a-zA-Z0-9-]+)/gu, "@\u200b$1")
    .trim();
}

export function formatSeverityBadge(severity: unknown): string {
  const normalized = String(severity ?? "info")
    .trim()
    .toLowerCase();
  switch (normalized) {
    case "critical":
      return "🔴 **CRITICAL**";
    case "high":
    case "error":
      return "🟠 **HIGH**";
    case "medium":
    case "warning":
    case "warn":
      return "🟡 **MEDIUM**";
    case "low":
      return "🔵 **LOW**";
    default:
      return "⚪ **INFO**";
  }
}

function formatOutcomeBadge(outcome: unknown): string {
  const normalized = String(outcome ?? "fail")
    .trim()
    .toLowerCase();
  if (normalized === "pass" || normalized === "unblocked") {
    return `✅ \`${normalized}\``;
  }
  if (
    normalized === "hold" ||
    normalized === "needs-human" ||
    normalized === "escalate-max-rounds"
  ) {
    return `⏸️ \`${normalized}\``;
  }
  if (normalized === "skip" || normalized === "no-changes") {
    return `ℹ️ \`${normalized}\``;
  }
  return `❌ \`${normalized}\``;
}

export interface PrVerdictCommentInput {
  readonly outcome: string;
  readonly headSha: string;
  readonly codeVerdict: string;
  readonly codeProvenance?: string;
  readonly codeFindingsCount?: number;
  readonly securityVerdict: string;
  readonly securityProvenance?: string;
  readonly securitySkipReason?: string;
  readonly securityFindingsCount?: number;
  readonly specStatus?: string;
  readonly verifyHold?: boolean;
  readonly coverageMode?: string;
  readonly shardCount?: number | string;
  readonly riskTier?: string;
  readonly riskScore?: number | string;
  readonly dependabotTier?: string;
  readonly failureReasons?: readonly string[];
  readonly holdReasons?: readonly string[];
  readonly findings?: readonly {
    readonly lane?: string;
    readonly severity?: string;
    readonly path?: string;
    readonly line?: number;
    readonly message?: string;
    readonly action?: string;
  }[];
}

export function renderPrVerdictComment(input: PrVerdictCommentInput): string {
  const shortSha = String(input.headSha ?? "").slice(0, 7) || "unknown";
  const failureReasons = Array.isArray(input.failureReasons)
    ? input.failureReasons.map(sanitizeInlineCommentText).filter(Boolean)
    : [];
  const holdReasons = Array.isArray(input.holdReasons)
    ? input.holdReasons.map(sanitizeInlineCommentText).filter(Boolean)
    : [];
  const findings = Array.isArray(input.findings) ? input.findings : [];

  const codeDetail = input.codeProvenance
    ? `\`${escapeCell(input.codeVerdict)}\` (${input.codeFindingsCount ?? 0} finding(s), provenance: \`${escapeCell(input.codeProvenance)}\`)`
    : `\`${escapeCell(input.codeVerdict)}\` (${input.codeFindingsCount ?? 0} finding(s))`;
  const secDetail =
    input.securityVerdict === "skip" && input.securitySkipReason
      ? `\`skip\` (reason: \`${escapeCell(input.securitySkipReason)}\`)`
      : input.securityProvenance
        ? `\`${escapeCell(input.securityVerdict)}\` (${input.securityFindingsCount ?? 0} finding(s), provenance: \`${escapeCell(input.securityProvenance)}\`)`
        : `\`${escapeCell(input.securityVerdict)}\` (${input.securityFindingsCount ?? 0} finding(s))`;

  const lines = [
    PR_VERDICT_COMMENT_MARKER,
    `### Factory PR Pipeline: ${formatOutcomeBadge(input.outcome)} (\`${shortSha}\`)`,
    "",
    "| Check | Result |",
    "| --- | --- |",
    `| Code review | ${codeDetail} |`,
    `| Security review | ${secDetail} |`,
  ];
  if (input.specStatus) {
    lines.push(
      `| Spec verify | \`${escapeCell(input.specStatus)}\` (verifyHold=${Boolean(input.verifyHold)}) |`,
    );
  }
  lines.push(
    `| Coverage & Risk | \`${escapeCell(input.coverageMode || "full")}\` (${escapeCell(input.shardCount ?? 1)} shard(s)) · \`${escapeCell(input.riskTier || "unknown")}\` (${escapeCell(input.riskScore ?? 0)}/100) |`,
  );
  if (input.dependabotTier && input.dependabotTier !== "not-dependabot") {
    lines.push(`| Dependabot tier | \`${escapeCell(input.dependabotTier)}\` |`);
  }

  if (failureReasons.length > 0) {
    lines.push(
      "",
      "<details open>",
      `<summary>❌ Failure reasons (${failureReasons.length})</summary>`,
      "",
      ...failureReasons.map((reason) => `- ${reason}`),
      "",
      "</details>",
    );
  }

  if (holdReasons.length > 0) {
    lines.push(
      "",
      "<details open>",
      `<summary>⏸️ Hold reasons (${holdReasons.length})</summary>`,
      "",
      ...holdReasons.map((reason) => `- ${reason}`),
      "",
      "</details>",
    );
  }

  if (findings.length > 0) {
    const openAttr =
      input.outcome !== "pass" && findings.length <= 5 ? " open" : "";
    lines.push(
      "",
      `<details${openAttr}>`,
      `<summary>Findings (${findings.length})</summary>`,
      "",
    );
    for (const finding of findings) {
      const badge = formatSeverityBadge(finding.severity);
      const lane = sanitizeInlineCommentText(finding.lane || "review");
      const safePath = sanitizeInlineCommentText(finding.path);
      const loc = safePath
        ? `\`${safePath}${finding.line ? `:${finding.line}` : ""}\``
        : "(general)";
      const safeAct = sanitizeInlineCommentText(finding.action);
      const act = safeAct ? `; *Fix:* ${safeAct}` : "";
      lines.push(
        `- ${badge} \`${lane}\` ${loc}: ${sanitizeInlineCommentText(finding.message)}${act}`,
      );
    }
    lines.push("", "</details>");
  }

  return `${lines.join("\n").slice(0, MAX_COMMENT_LENGTH)}\n`;
}

function extractUnblockStickyState(previousBody: string): {
  readonly markers: readonly string[];
  readonly history: readonly string[];
} {
  const markers: string[] = [];
  const seenMarkers = new Set<string>();
  for (const match of previousBody.matchAll(UNBLOCK_ROUND_MARKER_RE)) {
    const round = Number.parseInt(match[1] ?? "0", 10);
    const sha = String(match[2] ?? "").toLowerCase();
    const canonical = `<!-- factory-unblock-round: ${round} head=${sha} -->`;
    if (!seenMarkers.has(canonical)) {
      seenMarkers.add(canonical);
      markers.push(canonical);
    }
  }

  const history: string[] = [];
  const startIdx = previousBody.indexOf(UNBLOCK_HISTORY_START);
  const endIdx = previousBody.indexOf(UNBLOCK_HISTORY_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const rawBlock = previousBody.slice(
      startIdx + UNBLOCK_HISTORY_START.length,
      endIdx,
    );
    for (const line of rawBlock.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("- ")) {
        history.push(trimmed);
      }
    }
  }
  return { markers, history };
}

export interface UnblockStickyCommentInput {
  readonly status: string;
  readonly round: number | string;
  readonly maxRounds: number | string;
  readonly summary: string;
  readonly verificationCommand?: string;
  readonly pushed?: boolean;
  readonly newHeadSha?: string;
  readonly pushOutcome?: string;
  readonly escalationReason?: string;
  readonly escalated?: boolean;
  readonly marker?: string;
  readonly previousBody?: string;
  readonly resolvedThreadCount?: number;
}

export function renderUnblockStickyComment(
  input: UnblockStickyCommentInput,
): string {
  const prev = extractUnblockStickyState(String(input.previousBody ?? ""));
  const markers = [...prev.markers];
  const currentMarker = String(input.marker ?? "").trim();
  if (currentMarker !== "" && !markers.includes(currentMarker)) {
    markers.push(currentMarker);
  }

  const safeSummary = sanitizeInlineCommentText(input.summary);
  const roundLabel = `${input.round}/${input.maxRounds}`;
  const heading = input.escalated
    ? `### Factory Unblock: Escalated (${formatOutcomeBadge(input.status)})`
    : `### Factory Unblock: Round ${roundLabel} (${formatOutcomeBadge(input.status)})`;

  const lines = [UNBLOCK_STICKY_COMMENT_MARKER, heading, "", safeSummary];

  if (input.verificationCommand) {
    lines.push(
      "",
      `- **Verification:** \`${sanitizeInlineCommentText(input.verificationCommand)}\``,
    );
  }
  if (input.pushed && input.newHeadSha) {
    lines.push(`- **New head:** \`${String(input.newHeadSha).slice(0, 7)}\``);
  } else if (input.pushOutcome === "failure") {
    lines.push(
      "- **Push:** failed (`git push --force-with-lease` rejected or errored)",
    );
  }
  if (
    typeof input.resolvedThreadCount === "number" &&
    Number.isInteger(input.resolvedThreadCount) &&
    input.resolvedThreadCount > 0
  ) {
    lines.push(`- **Resolved threads:** ${input.resolvedThreadCount}`);
  }
  if (input.escalationReason) {
    lines.push(
      `- **Escalation:** ${sanitizeInlineCommentText(input.escalationReason)}`,
    );
  }
  if (input.escalated) {
    lines.push(
      "",
      `Added \`needs-human\` after ${input.maxRounds} bounded unblock round(s).`,
    );
  }

  const entryLabel = input.escalated
    ? "**Escalated**"
    : `**Round ${roundLabel}**`;
  const currentHistoryEntry = `- ${entryLabel} (${formatOutcomeBadge(input.status)})${input.pushed && input.newHeadSha ? ` \`${String(input.newHeadSha).slice(0, 7)}\`` : ""}: ${safeSummary}`;
  const allHistory = [...prev.history, currentHistoryEntry];

  const markersSuffix =
    markers.length > 0 ? `\n\n${markers.join("\n")}\n` : "\n";
  const maxBodyBudget = Math.max(0, MAX_COMMENT_LENGTH - markersSuffix.length);

  const historyOpen = [
    "",
    "<details>",
    `<summary>Unblock round history (${allHistory.length} update(s))</summary>`,
    "",
    UNBLOCK_HISTORY_START,
  ];
  const historyClose = [UNBLOCK_HISTORY_END, "", "</details>"];

  const basePrefix = lines.join("\n");
  const historyOverhead =
    `${historyOpen.join("\n")}\n${historyClose.join("\n")}`.length + 2;
  const keptHistory: string[] = [];
  let usedHistory = 0;
  const historyBudget = Math.max(
    0,
    maxBodyBudget - basePrefix.length - historyOverhead,
  );
  for (let i = allHistory.length - 1; i >= 0; i -= 1) {
    const entry = allHistory[i] as string;
    const cost = entry.length + 1;
    if (keptHistory.length > 0 && usedHistory + cost > historyBudget) break;
    keptHistory.unshift(entry);
    usedHistory += cost;
  }

  const fullPrefix = [...lines, ...historyOpen, ...keptHistory, ...historyClose]
    .join("\n")
    .slice(0, maxBodyBudget);

  return `${fullPrefix}${markersSuffix}`;
}

export function renderFrontierStepSummary(stack: StackFrontierVerdict): string {
  const lines = [
    "### PR Readiness Frontier",
    "",
    `Frontier PR: ${stack.frontierPr === null ? "none (all ready)" : `#${stack.frontierPr}`}`,
    "",
    "| PR | Head | Status | Exit | Detail |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const verdict of stack.verdicts) {
    const detail = describeVerdict(verdict);
    lines.push(
      `| #${verdict.number} | \`${verdict.headSha.slice(0, 7)}\` | \`${verdict.status}\` | \`${verdict.exitCode}\` | ${escapeCell(detail)} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function describeVerdict(verdict: PrVerdict): string {
  if (verdict.status === "READY") {
    return `${verdict.proof.ci.checks.length} clean check(s)`;
  }
  if (verdict.status === "WAITING") {
    const parts: string[] = [];
    if (verdict.pendingChecks.length > 0) {
      parts.push(`pending: ${verdict.pendingChecks.join(", ")}`);
    }
    if (verdict.ownerGatePending) {
      parts.push("owner approval gate pending");
    }
    return parts.join("; ") || "waiting for mergeability";
  }
  return `[${verdict.tier}] ${verdict.reasons.join("; ")}`;
}

export function writeStepSummary(
  markdown: string,
  summaryPath: string | undefined = process.env.GITHUB_STEP_SUMMARY,
): boolean {
  if (typeof summaryPath !== "string" || summaryPath.trim() === "") {
    return false;
  }
  appendFileSync(summaryPath, markdown, "utf8");
  return true;
}
