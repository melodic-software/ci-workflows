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
import {
  formatOutcomeBadge,
  formatSeverityBadge,
  PR_VERDICT_COMMENT_MARKER,
  type PrVerdictCommentInput,
  renderPrVerdictComment,
  sanitizeInlineCommentText,
} from "./verdict-comment-renderer.ts";

export type { PrVerdictCommentInput };
export {
  formatSeverityBadge,
  PR_VERDICT_COMMENT_MARKER,
  renderPrVerdictComment,
  renderStageStepSummary,
};

export const UNBLOCK_STICKY_COMMENT_MARKER =
  "<!-- factory-pr-pipeline-unblock -->";

const UNBLOCK_HISTORY_START = "<!-- factory-unblock-history:start -->";
const UNBLOCK_HISTORY_END = "<!-- factory-unblock-history:end -->";
const UNBLOCK_ROUND_MARKER_RE =
  /<!--\s*factory-unblock-round:\s*(\d+)\s+head=([0-9a-f]{40})\s*-->/giu;
const UNBLOCK_PUSH_FAILURE_MARKER_RE =
  /<!--\s*factory-unblock-push-failures:\s*(\d+)\s+head=([0-9a-f]{40})\s*-->/giu;
const UNBLOCK_DEFERRAL_MARKER_RE =
  /<!--\s*factory-unblock-deferred:\s*run=(\d+)\s+head=([0-9a-f]{40})\s*-->/giu;
const MAX_COMMENT_LENGTH = 60000;

function canonicalDeferralMarkers(text: string): string[] {
  return [...text.matchAll(UNBLOCK_DEFERRAL_MARKER_RE)].map(
    (match) =>
      `<!-- factory-unblock-deferred: run=${match[1]} head=${String(match[2]).toLowerCase()} -->`,
  );
}

function extractUnblockStickyState(previousBody: string): {
  readonly markers: readonly string[];
  readonly pushFailureCounts: ReadonlyMap<string, number>;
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

  for (const canonical of canonicalDeferralMarkers(previousBody)) {
    if (!seenMarkers.has(canonical)) {
      seenMarkers.add(canonical);
      markers.push(canonical);
    }
  }

  const pushFailureCounts = new Map<string, number>();
  for (const match of previousBody.matchAll(UNBLOCK_PUSH_FAILURE_MARKER_RE)) {
    const count = Number.parseInt(match[1] ?? "0", 10);
    const sha = String(match[2] ?? "").toLowerCase();
    if (Number.isInteger(count) && count > 0) {
      pushFailureCounts.set(
        sha,
        Math.max(pushFailureCounts.get(sha) ?? 0, count),
      );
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
  return { markers, pushFailureCounts, history };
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
  readonly pushFailureMarker?: string;
  readonly deferralMarker?: string;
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
  for (const canonical of canonicalDeferralMarkers(
    String(input.deferralMarker ?? ""),
  )) {
    if (!markers.includes(canonical)) markers.push(canonical);
  }
  const pushFailureCounts = new Map(prev.pushFailureCounts);
  const currentPushMarker = String(input.pushFailureMarker ?? "").trim();
  if (currentPushMarker !== "") {
    let matched = false;
    for (const match of currentPushMarker.matchAll(
      UNBLOCK_PUSH_FAILURE_MARKER_RE,
    )) {
      const count = Number.parseInt(match[1] ?? "0", 10);
      const sha = String(match[2] ?? "").toLowerCase();
      if (Number.isInteger(count) && count > 0) {
        pushFailureCounts.set(
          sha,
          Math.max(pushFailureCounts.get(sha) ?? 0, count),
        );
        matched = true;
      }
    }
    if (!matched && !markers.includes(currentPushMarker)) {
      markers.push(currentPushMarker);
    }
  }
  for (const [sha, count] of pushFailureCounts.entries()) {
    markers.push(
      `<!-- factory-unblock-push-failures: ${count} head=${sha} -->`,
    );
  }

  const safeSummary = sanitizeInlineCommentText(input.summary);
  const roundLabel = `${input.round}/${input.maxRounds}`;
  const deferred = input.status === "deferred";
  const heading = input.escalated
    ? `### Factory Unblock: Escalated (${formatOutcomeBadge(input.status)})`
    : deferred
      ? `### Factory Unblock: Deferred (${formatOutcomeBadge(input.status)})`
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
    : deferred
      ? "**Deferred**"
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
