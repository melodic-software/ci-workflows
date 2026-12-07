/**
 * Pure intake triage lifecycle helpers (zero Node builtins, zero I/O):
 * - Deterministic SHA-256 hashing of issue title + body for idempotent dedup.
 * - Trusted-bot sticky comment matching and 5-minute duplicate suppression.
 * - Concise, progressive-disclosure sticky triage comment rendering (zero em-dashes).
 */

import { sha256Hex } from "../../shared/sha256.ts";
import { escapeMarkdownTableCell } from "../../shared/step-summary-format.ts";

export const INTAKE_TRIAGE_COMMENT_MARKER = "<!-- factory-intake-triage -->";
export const DEFAULT_INTAKE_DEDUP_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_INTAKE_TRUSTED_BOTS = Object.freeze([
  "github-actions",
] as const);

const INTAKE_BODY_SHA256_RE =
  /<!--\s*factory-intake-body-sha256:\s*([0-9a-f]{64})\s*-->/iu;
const VALID_SHA256_RE = /^[0-9a-f]{64}$/iu;
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu;
const MAX_INTAKE_COMMENT_CHARS = 8000;

export interface IntakeCommentSnapshot {
  readonly id?: number;
  readonly authorLogin?: string;
  readonly authorType?: string;
  readonly body?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface IntakeDeduplicationInput {
  readonly title: string;
  readonly body: string;
  readonly workStatus?: string | null;
  readonly comments: readonly IntakeCommentSnapshot[];
  readonly trustedBots?: readonly string[];
  readonly nowMs?: number;
  readonly dedupWindowMs?: number;
}

export interface IntakeDeduplicationDecision {
  readonly alreadyTriaged: boolean;
  readonly bodySha256: string;
  readonly reason: string;
  readonly existingCommentId: number | null;
}

export interface IntakeTriageCommentInput {
  readonly issueType: string;
  readonly labelsApplied: readonly string[];
  readonly needsHuman: boolean;
  readonly conwipEligible: boolean;
  readonly summary: string;
  readonly bodySha256: string;
  readonly escalationReason?: string;
  readonly duplicateOf?: number | null;
  readonly dossierRecommendation?: string;
  readonly detailComment?: string;
}

function normalizeBotLogin(login: unknown): string {
  return String(login ?? "")
    .replace(/\[bot\]$/iu, "")
    .trim()
    .toLowerCase();
}

function sanitizeIntakeInline(value: unknown, maxLen: number): string {
  return String(value ?? "")
    .replaceAll(BIDI_CONTROL_RE, "")
    .replaceAll(/[\r\n]+/gu, " ")
    .replaceAll(/\s*\u2014\s*/gu, " - ")
    .replaceAll("<!--", "")
    .replaceAll("-->", "")
    .replaceAll(/@(?!\u200b)/gu, "@\u200b")
    .trim()
    .slice(0, maxLen);
}

function sanitizeIntakeMultiline(value: unknown, maxLen: number): string {
  return String(value ?? "")
    .replaceAll(BIDI_CONTROL_RE, "")
    .replaceAll("\r\n", "\n")
    .replaceAll(/\s*\u2014\s*/gu, " - ")
    .replaceAll("<!--", "")
    .replaceAll("-->", "")
    .replaceAll(/@(?!\u200b)/gu, "@\u200b")
    .trim()
    .slice(0, maxLen);
}

/**
 * Compute deterministic SHA-256 hex digest of an issue's normalized title and body.
 */
export function computeIntakeBodySha256(title: string, body: string): string {
  const normalizedTitle = String(title ?? "")
    .replaceAll("\r\n", "\n")
    .trim();
  const normalizedBody = String(body ?? "")
    .replaceAll("\r\n", "\n")
    .trim();
  return sha256Hex(JSON.stringify([normalizedTitle, normalizedBody]));
}

/**
 * Format the hidden HTML marker recording the triaged issue body hash.
 */
export function formatIntakeBodySha256Marker(sha256: string): string {
  return `<!-- factory-intake-body-sha256: ${sha256.toLowerCase()} -->`;
}

/**
 * Extract the 64-hex SHA-256 hash recorded in a sticky intake triage comment.
 */
export function extractIntakeBodySha256(commentBody: string): string | null {
  const match = INTAKE_BODY_SHA256_RE.exec(String(commentBody ?? ""));
  const captured = match?.[1];
  return captured ? captured.toLowerCase() : null;
}

/**
 * Find the latest trusted-bot sticky intake triage comment, ignoring user-forged markers.
 */
export function findTrustedIntakeComment(
  comments: readonly IntakeCommentSnapshot[],
  trustedBots: readonly string[] = DEFAULT_INTAKE_TRUSTED_BOTS,
): IntakeCommentSnapshot | null {
  const trustedSet = new Set(
    trustedBots.map(normalizeBotLogin).filter(Boolean),
  );
  let matched: IntakeCommentSnapshot | null = null;
  for (const comment of comments) {
    if (comment.authorType !== "Bot") continue;
    if (!trustedSet.has(normalizeBotLogin(comment.authorLogin))) continue;
    if (typeof comment.body !== "string") continue;
    if (!comment.body.includes(INTAKE_TRIAGE_COMMENT_MARKER)) continue;
    matched = comment;
  }
  return matched;
}

/**
 * Decide whether an issue is already triaged for its current title + body.
 * Skips duplicate runs when a trusted sticky comment has the same body hash and
 * either native `Work status` has moved past `needs-triage` or triage completed
 * within the cooldown window.
 */
export function evaluateIntakeDeduplication(
  input: IntakeDeduplicationInput,
): IntakeDeduplicationDecision {
  const bodySha256 = computeIntakeBodySha256(input.title, input.body);
  const existing = findTrustedIntakeComment(input.comments, input.trustedBots);
  const existingCommentId =
    typeof existing?.id === "number" &&
    Number.isInteger(existing.id) &&
    existing.id > 0
      ? existing.id
      : null;

  if (!existing) {
    return Object.freeze({
      alreadyTriaged: false,
      bodySha256,
      reason: "no-prior-triage-comment",
      existingCommentId: null,
    });
  }

  const recordedSha = extractIntakeBodySha256(existing.body ?? "");
  if (recordedSha !== bodySha256) {
    return Object.freeze({
      alreadyTriaged: false,
      bodySha256,
      reason: "issue-content-changed",
      existingCommentId,
    });
  }

  const normalizedWorkStatus = String(input.workStatus ?? "")
    .trim()
    .toLowerCase();
  const pendingTriage =
    normalizedWorkStatus === "" || normalizedWorkStatus === "needs-triage";
  if (!pendingTriage) {
    return Object.freeze({
      alreadyTriaged: true,
      bodySha256,
      reason: "already-triaged-work-status",
      existingCommentId,
    });
  }

  const commentTs = Date.parse(existing.updatedAt || existing.createdAt || "");
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs)
      ? input.nowMs
      : Date.now();
  const dedupWindowMs =
    typeof input.dedupWindowMs === "number" && input.dedupWindowMs >= 0
      ? input.dedupWindowMs
      : DEFAULT_INTAKE_DEDUP_WINDOW_MS;

  if (Number.isFinite(commentTs) && nowMs - commentTs <= dedupWindowMs) {
    return Object.freeze({
      alreadyTriaged: true,
      bodySha256,
      reason: "already-triaged-within-cooldown",
      existingCommentId,
    });
  }

  return Object.freeze({
    alreadyTriaged: false,
    bodySha256,
    reason: "manual-retriage-after-cooldown",
    existingCommentId,
  });
}

/**
 * Render the concise, progressive-disclosure sticky issue comment for intake triage.
 * Guarantees zero em-dashes, neutralized `@` mentions, and an embedded body-hash marker.
 */
export function renderIntakeTriageComment(
  input: IntakeTriageCommentInput,
): string {
  const safeType =
    sanitizeIntakeInline(input.issueType || "unknown", 64).replaceAll(
      "`",
      "'",
    ) || "unknown";
  const status = input.needsHuman ? "needs-human" : "triaged";
  const safeSummary =
    sanitizeIntakeInline(input.summary || "triage completed", 600) ||
    "triage completed";
  const safeLabels = input.labelsApplied
    .map((label) => sanitizeIntakeInline(label, 64).replaceAll("`", "'"))
    .filter(Boolean);
  const labelsCell =
    safeLabels.length > 0
      ? safeLabels
          .map((label) => `\`${escapeMarkdownTableCell(label)}\``)
          .join(", ")
      : "none";

  const lines = [
    INTAKE_TRIAGE_COMMENT_MARKER,
    `### Factory Intake: ${safeType} (${status})`,
    "",
    "| Type | Labels applied | Needs human | CONWIP eligible |",
    "| --- | --- | --- | --- |",
    `| \`${escapeMarkdownTableCell(safeType)}\` | ${labelsCell} | \`${String(Boolean(input.needsHuman))}\` | \`${String(Boolean(input.conwipEligible))}\` |`,
    "",
    safeSummary,
  ];

  const detailLines: string[] = [];
  const safeEscalation = sanitizeIntakeInline(
    input.escalationReason ?? "",
    500,
  );
  if (safeEscalation !== "") {
    detailLines.push(`- **Escalation:** ${safeEscalation}`);
  }
  if (
    typeof input.duplicateOf === "number" &&
    Number.isInteger(input.duplicateOf) &&
    input.duplicateOf > 0
  ) {
    detailLines.push(`- **Possible duplicate:** #${String(input.duplicateOf)}`);
  }
  const safeDossierRec = sanitizeIntakeInline(
    input.dossierRecommendation ?? "",
    64,
  ).replaceAll("`", "'");
  if (safeDossierRec !== "") {
    detailLines.push(
      `- **Recommended dossier command (manual trigger required):** \`${safeDossierRec}\``,
    );
  }
  const safeDetail = sanitizeIntakeMultiline(input.detailComment ?? "", 2500);
  if (safeDetail !== "" && safeDetail !== safeSummary) {
    if (detailLines.length > 0) detailLines.push("");
    detailLines.push(safeDetail);
  }

  if (detailLines.length > 0) {
    lines.push(
      "",
      "<details>",
      "<summary>Triage details</summary>",
      "",
      ...detailLines,
      "",
      "</details>",
    );
  }

  const hashMarker = VALID_SHA256_RE.test(input.bodySha256)
    ? `\n\n${formatIntakeBodySha256Marker(input.bodySha256)}`
    : "";
  const bodyBudget = Math.max(0, MAX_INTAKE_COMMENT_CHARS - hashMarker.length);
  const prefix = lines.join("\n").slice(0, bodyBudget);
  return `${prefix}${hashMarker}\n`;
}
