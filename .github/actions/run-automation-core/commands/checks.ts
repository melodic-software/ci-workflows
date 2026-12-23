/**
 * Checks and stage-summary subcommands for `run-automation-core`.
 */

import { assertSoundStageReport } from "#automation-core/capabilities/pull-request-review";
import { evaluateChecksOutcome } from "#automation-core/checks";
import { DEFAULT_CONFIG_PATH } from "#automation-core/config";
import { renderStageStepSummary } from "#automation-core/presentation";
import { sanitizeClosedToken } from "#automation-core/telemetry";
import {
  type CheckSeverity,
  REMEDIATION_KINDS,
  type RemediationKind,
  type StageFinding,
  type StageReport,
} from "#automation-core/types";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./shared.ts";

function normalizeStageFindings(
  raw: unknown,
): readonly StageFinding[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const findings: StageFinding[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item))
      continue;
    const rec = item as Record<string, unknown>;
    const severity: CheckSeverity = sanitizeClosedToken(
      rec.severity,
      ["error", "warning", "info"] as const,
      "info",
    );
    const remediationKind: RemediationKind | undefined =
      typeof rec.remediationKind === "string"
        ? sanitizeClosedToken(
            rec.remediationKind,
            REMEDIATION_KINDS,
            "deterministic-check",
          )
        : undefined;
    findings.push({
      severity,
      message: String(rec.message ?? ""),
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec.line === "number" ? { line: rec.line } : {}),
      ...(typeof rec.proofCommand === "string"
        ? { proofCommand: rec.proofCommand }
        : {}),
      ...(remediationKind !== undefined ? { remediationKind } : {}),
    });
  }
  return findings;
}

function handleRenderSummary(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const rawStatus = String(payload.status ?? "pass");
  const status: StageReport["status"] =
    rawStatus === "fail" || rawStatus === "skip" || rawStatus === "hold"
      ? rawStatus
      : "pass";
  const findings = normalizeStageFindings(payload.findings);
  const inputReport: StageReport = {
    stageId: String(payload.stageId ?? payload.stage ?? "summary"),
    status,
    summary: String(payload.summary ?? ""),
    ...(findings !== undefined ? { findings } : {}),
  };
  const report = assertSoundStageReport(inputReport, {
    requireRunProvenErrors: Boolean(payload.requireRunProvenErrors),
  });
  const markdown = renderStageStepSummary(report);
  return {
    outputs: { "result-json": JSON.stringify(report) },
    summaryMarkdown: markdown,
  };
}

function handleEvaluateChecks(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const configPath =
    typeof payload.configPath === "string" && payload.configPath !== ""
      ? payload.configPath
      : DEFAULT_CONFIG_PATH;
  const outcomes =
    payload.outcomes &&
    typeof payload.outcomes === "object" &&
    !Array.isArray(payload.outcomes)
      ? (payload.outcomes as Record<string, string | undefined>)
      : {};
  const evaluated = evaluateChecksOutcome({ configPath, outcomes });
  return {
    outputs: {
      "result-json": JSON.stringify(evaluated),
      outcome: evaluated.outcome,
    },
    summaryMarkdown: evaluated.summaryMarkdown,
  };
}

export const CHECKS_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["render-summary", handleRenderSummary],
  ["evaluate-checks", handleEvaluateChecks],
];
