/**
 * `$GITHUB_STEP_SUMMARY` Markdown renderer backend.
 * Produces structured human-readable tables without workflow annotations as machine IPC.
 */

import { appendFileSync } from "node:fs";

/** @typedef {import("../../shared/types.js").PrVerdict} PrVerdict */
/** @typedef {import("../../shared/types.js").StackFrontierVerdict} StackFrontierVerdict */
/** @typedef {import("../../shared/types.js").StageReport} StageReport */

/** @param {unknown} value @returns {string} */
function escapeCell(value) {
  return String(value ?? "")
    .replaceAll("\r\n", " ")
    .replaceAll("\n", " ")
    .replaceAll("|", "\\|")
    .trim();
}

/**
 * Render a StageReport as a Markdown section for `$GITHUB_STEP_SUMMARY`.
 * @param {StageReport} report
 * @returns {string}
 */
export function renderStageStepSummary(report) {
  const lines = [
    `### Factory Stage: \`${escapeCell(report.stageId)}\``,
    "",
    `| Field | Value |`,
    `| --- | --- |`,
    `| Status | \`${escapeCell(report.status)}\` |`,
    `| Summary | ${escapeCell(report.summary)} |`,
  ];
  if (report.metrics) {
    for (const [key, value] of Object.entries(report.metrics)) {
      lines.push(`| ${escapeCell(key)} | \`${escapeCell(value)}\` |`);
    }
  }
  const findings = report.findings ?? [];
  if (findings.length > 0) {
    lines.push("", "| Severity | Finding | Proof |", "| --- | --- | --- |");
    for (const item of findings) {
      lines.push(
        `| \`${escapeCell(item.severity)}\` | ${escapeCell(item.message)} | ${item.proofCommand ? `\`${escapeCell(item.proofCommand)}\`` : "—"} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Render a StackFrontierVerdict as a Markdown table for `$GITHUB_STEP_SUMMARY`.
 * @param {StackFrontierVerdict} stack
 * @returns {string}
 */
export function renderFrontierStepSummary(stack) {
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

/** @param {PrVerdict} verdict @returns {string} */
function describeVerdict(verdict) {
  if (verdict.status === "READY") {
    return `${verdict.proof.ci.checks.length} clean check(s)`;
  }
  if (verdict.status === "WAITING") {
    const parts = [];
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

/**
 * Append rendered Markdown to `$GITHUB_STEP_SUMMARY` when configured.
 * @param {string} markdown
 * @param {string | undefined} [summaryPath]
 * @returns {boolean}
 */
export function writeStepSummary(
  markdown,
  summaryPath = process.env.GITHUB_STEP_SUMMARY,
) {
  if (typeof summaryPath !== "string" || summaryPath.trim() === "") {
    return false;
  }
  appendFileSync(summaryPath, markdown, "utf8");
  return true;
}
