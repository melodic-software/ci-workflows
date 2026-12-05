/**
 * Pure Markdown formatting helpers for `$GITHUB_STEP_SUMMARY`.
 * Zero filesystem, process, or network imports so domain slices stay I/O-free.
 */

import type { StageReport } from "./types.ts";

export function escapeMarkdownTableCell(value: unknown): string {
  return String(value ?? "")
    .replaceAll("\r\n", " ")
    .replaceAll("\n", " ")
    .replaceAll("|", "\\|")
    .trim();
}

/**
 * Render a StageReport as a Markdown section for `$GITHUB_STEP_SUMMARY`.
 */
export function renderStageStepSummary(report: StageReport): string {
  const lines = [
    `### Factory Stage: \`${escapeMarkdownTableCell(report.stageId)}\``,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Status | \`${escapeMarkdownTableCell(report.status)}\` |`,
    `| Summary | ${escapeMarkdownTableCell(report.summary)} |`,
  ];
  if (report.metrics) {
    for (const [key, value] of Object.entries(report.metrics)) {
      lines.push(
        `| ${escapeMarkdownTableCell(key)} | \`${escapeMarkdownTableCell(value)}\` |`,
      );
    }
  }
  const findings = report.findings ?? [];
  if (findings.length > 0) {
    lines.push("", "| Severity | Finding | Proof |", "| --- | --- | --- |");
    for (const item of findings) {
      lines.push(
        `| \`${escapeMarkdownTableCell(item.severity)}\` | ${escapeMarkdownTableCell(item.message)} | ${item.proofCommand ? `\`${escapeMarkdownTableCell(item.proofCommand)}\`` : "-"} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
