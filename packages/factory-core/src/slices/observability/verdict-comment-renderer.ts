/**
 * Pure sticky PR verdict comment renderer for `factory-pr-pipeline`.
 * Renders normal verdicts, Codex fallback provenance, and Tier-3 pre-AI
 * deterministic-only mode notices with high/critical merge-risk file checklists.
 * Zero Node builtins, zero I/O.
 */

import { stripInvisibleChars } from "../../shared/invisible-text.ts";
import { escapeMarkdownTableCell as escapeCell } from "../../shared/step-summary-format.ts";
import { redactSensitiveTokens } from "../../shared/token-redaction.ts";

export const PR_VERDICT_COMMENT_MARKER = "<!-- factory-pr-pipeline-verdict -->";

function sanitizeMetaToken(value: unknown, fallback: string): string {
  const cleaned = sanitizeInlineCommentText(value || fallback)
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, "");
  return cleaned || fallback;
}

/** GitHub rejects a comment body over 65536 characters. */
const MAX_COMMENT_LENGTH = 60000;
const CUT_NOTICE = "\n\n(cut)";
const PRE_AI_PROVENANCES = new Set([
  "factory-off-deterministic",
  "degraded-deterministic",
]);

export function sanitizeInlineCommentText(value: unknown): string {
  return redactSensitiveTokens(
    stripInvisibleChars(String(value ?? "")).replaceAll(/[\r\n]+/gu, " "),
  )
    .replaceAll("`", "'")
    .replaceAll("<!--", "&lt;!--")
    .replaceAll(/@([a-zA-Z0-9-]+)/gu, "@\u200b$1")
    .trim();
}

/** Keep untrusted text from rendering as HTML, a link or an image. */
function sanitizeMarkdownText(value: unknown): string {
  return sanitizeInlineCommentText(value)
    .replaceAll("<", "&lt;")
    .replaceAll("[", "&#91;")
    .replaceAll(/[\\*_]/gu, "\\$&");
}

const MAX_REASONS = 20;

function reasonLines(reasons: readonly string[]): string[] {
  const lines = reasons.slice(0, MAX_REASONS).map((reason) => `- ${reason}`);
  const omitted = reasons.length - lines.length;
  return omitted > 0 ? [...lines, `- (cut) ${omitted} more not shown.`] : lines;
}

function boundCommentBody(body: string): string {
  if (body.length <= MAX_COMMENT_LENGTH) return body;
  const kept = body
    .slice(0, MAX_COMMENT_LENGTH - CUT_NOTICE.length)
    .replace(/\p{Surrogate}$/u, "");
  return `${kept}${CUT_NOTICE}`;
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

export function formatOutcomeBadge(outcome: unknown): string {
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
  readonly specProvenance?: string;
  readonly verifyHold?: boolean;
  readonly coverageMode?: string;
  readonly partitionCount?: number | string;
  readonly riskTier?: string;
  readonly riskScore?: number | string;
  readonly dependabotTier?: string;
  readonly failureReasons?: readonly string[];
  readonly holdReasons?: readonly string[];
  readonly degradedReasons?: readonly string[];
  readonly highRiskFiles?: readonly string[];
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
    ? input.failureReasons.map(sanitizeMarkdownText).filter(Boolean)
    : [];
  const holdReasons = Array.isArray(input.holdReasons)
    ? input.holdReasons.map(sanitizeMarkdownText).filter(Boolean)
    : [];
  const degradedReasons = Array.isArray(input.degradedReasons)
    ? input.degradedReasons.map(sanitizeMarkdownText).filter(Boolean)
    : [];
  const highRiskFiles = Array.isArray(input.highRiskFiles)
    ? input.highRiskFiles.map(sanitizeInlineCommentText).filter(Boolean)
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

  const provenances = [
    input.codeProvenance ?? "",
    input.securityProvenance ?? "",
    input.specProvenance ?? "",
  ];
  const isPreAiMode =
    degradedReasons.length > 0 ||
    provenances.some((p) => PRE_AI_PROVENANCES.has(p));
  const hasProviderOutage = provenances.includes("degraded-deterministic");

  const fullSha = sanitizeMetaToken(input.headSha, "unknown");
  const verdictMeta = [
    `sha=${fullSha}`,
    `outcome=${sanitizeMetaToken(input.outcome, "fail")}`,
    `code=${sanitizeMetaToken(input.codeVerdict, "fail")}`,
    `code_findings=${Math.max(0, Math.trunc(Number(input.codeFindingsCount ?? 0) || 0))}`,
    `code_provenance=${sanitizeMetaToken(input.codeProvenance, "none")}`,
    `security=${sanitizeMetaToken(input.securityVerdict, "fail")}`,
    `security_findings=${Math.max(0, Math.trunc(Number(input.securityFindingsCount ?? 0) || 0))}`,
    `security_provenance=${sanitizeMetaToken(input.securityProvenance, "none")}`,
  ].join(" ");

  const lines = [
    PR_VERDICT_COMMENT_MARKER,
    `<!-- factory-pr-pipeline-verdict:v1 ${verdictMeta} -->`,
    `### Factory PR Pipeline: ${formatOutcomeBadge(input.outcome)} (\`${shortSha}\`)`,
  ];

  if (isPreAiMode) {
    const modeLabel = hasProviderOutage
      ? "Pre-AI deterministic-only mode (degraded: AI providers unavailable)"
      : "Pre-AI deterministic-only mode (Factory OFF or AI review disabled)";
    lines.push(
      "",
      `> **${modeLabel}.** Deterministic CI gates remain active; unavailable AI stages were skipped.`,
    );
  }

  lines.push(
    "",
    "| Check | Result |",
    "| --- | --- |",
    `| Code review | ${codeDetail} |`,
    `| Security review | ${secDetail} |`,
  );
  if (input.specStatus) {
    const specDetail = input.specProvenance
      ? `\`${escapeCell(input.specStatus)}\` (verifyHold=${Boolean(input.verifyHold)}, provenance: \`${escapeCell(input.specProvenance)}\`)`
      : `\`${escapeCell(input.specStatus)}\` (verifyHold=${Boolean(input.verifyHold)})`;
    lines.push(`| Spec verify | ${specDetail} |`);
  }
  lines.push(
    `| Coverage & Risk | \`${escapeCell(input.coverageMode || "full")}\` (${escapeCell(input.partitionCount ?? 1)} shard(s)) · \`${escapeCell(input.riskTier || "unknown")}\` (${escapeCell(input.riskScore ?? 0)}/100) |`,
  );
  if (input.dependabotTier && input.dependabotTier !== "not-dependabot") {
    lines.push(`| Dependabot tier | \`${escapeCell(input.dependabotTier)}\` |`);
  }

  if (isPreAiMode && degradedReasons.length > 0) {
    lines.push(
      "",
      "<details open>",
      `<summary>ℹ️ Skipped AI stages (${degradedReasons.length})</summary>`,
      "",
      ...reasonLines(degradedReasons),
      "",
      "</details>",
    );
  }

  const normalizedRiskTier = String(input.riskTier ?? "")
    .trim()
    .toLowerCase();
  const isHighOrCriticalRisk =
    normalizedRiskTier === "high" || normalizedRiskTier === "critical";
  if (isPreAiMode && (isHighOrCriticalRisk || highRiskFiles.length > 0)) {
    lines.push(
      "",
      "<details open>",
      `<summary>⚠️ Manual human review recommended (${escapeCell(normalizedRiskTier || "elevated")} merge risk)</summary>`,
      "",
    );
    if (highRiskFiles.length > 0) {
      lines.push(
        "High/critical merge-risk files touched while AI review was unavailable:",
        "",
        ...highRiskFiles.map((filePath) => `- \`${filePath}\``),
      );
    } else {
      lines.push(
        "Merge-risk tier is high/critical while AI review was unavailable. Review the full diff manually before merging.",
      );
    }
    lines.push("", "</details>");
  }

  if (failureReasons.length > 0) {
    lines.push(
      "",
      "<details open>",
      `<summary>❌ Failure reasons (${failureReasons.length})</summary>`,
      "",
      ...reasonLines(failureReasons),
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
      ...reasonLines(holdReasons),
      "",
      "</details>",
    );
  }

  if (findings.length > 0) {
    const openAttr =
      input.outcome !== "pass" && findings.length <= 5 ? " open" : "";
    const total = Math.max(
      findings.length,
      (input.codeFindingsCount ?? 0) + (input.securityFindingsCount ?? 0),
    );
    const omitted = total - findings.length;
    lines.push(
      "",
      `<details${openAttr}>`,
      `<summary>Findings (${omitted > 0 ? `${findings.length} of ` : ""}${total})</summary>`,
      "",
    );
    for (const finding of findings) {
      const badge = formatSeverityBadge(finding.severity);
      const lane = sanitizeInlineCommentText(finding.lane || "review");
      const safePath = sanitizeInlineCommentText(finding.path);
      const loc = safePath
        ? `\`${safePath}${finding.line ? `:${finding.line}` : ""}\``
        : "(general)";
      const safeAct = sanitizeMarkdownText(finding.action);
      const act = safeAct ? `; *Fix:* ${safeAct}` : "";
      lines.push(
        `- ${badge} \`${lane}\` ${loc}: ${sanitizeMarkdownText(finding.message)}${act}`,
      );
    }
    if (omitted > 0) {
      lines.push(`- (cut) ${omitted} more finding(s) not shown.`);
    }
    lines.push("", "</details>");
  }

  return `${boundCommentBody(lines.join("\n"))}\n`;
}
