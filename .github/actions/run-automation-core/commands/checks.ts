import { assertSoundStageReport } from "#automation-core/capabilities/pull-request-review";
import { evaluateChecksOutcome } from "#automation-core/checks";
import { renderStageStepSummary } from "#automation-core/presentation";
import { sanitizeClosedToken } from "#automation-core/telemetry";
import {
  isPlainObject,
  REMEDIATION_KINDS,
  type StageFinding,
  type StageReport,
} from "#automation-core/types";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./shared.ts";

function toStageFinding(raw: Readonly<Record<string, unknown>>): StageFinding {
  return {
    severity: sanitizeClosedToken(raw.severity, ["error", "warning", "info"] as const, "info"),
    message: String(raw.message ?? ""),
    ...(typeof raw.path === "string" ? { path: raw.path } : {}),
    ...(typeof raw.line === "number" ? { line: raw.line } : {}),
    ...(typeof raw.proofCommand === "string" ? { proofCommand: raw.proofCommand } : {}),
    ...(typeof raw.remediationKind === "string"
      ? {
          remediationKind: sanitizeClosedToken(
            raw.remediationKind,
            REMEDIATION_KINDS,
            "deterministic-check",
          ),
        }
      : {}),
  };
}

function normalizeStageFindings(raw: unknown): readonly StageFinding[] | undefined {
  return Array.isArray(raw) ? raw.filter(isPlainObject).map(toStageFinding) : undefined;
}

function handleRenderSummary(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const rawStatus = String(payload.status ?? "pass");
  const status: StageReport["status"] =
    rawStatus === "fail" || rawStatus === "skip" || rawStatus === "hold" ? rawStatus : "pass";
  const findings = normalizeStageFindings(payload.findings);
  const inputReport: StageReport = {
    stageId: String(payload.stageId ?? payload.stage ?? "summary"),
    status,
    summary: String(payload.summary ?? ""),
    ...(findings === undefined ? {} : { findings }),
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
      : ctx.configPath;
  const outcomes =
    payload.outcomes && typeof payload.outcomes === "object" && !Array.isArray(payload.outcomes)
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

export const CHECKS_COMMANDS: readonly [string, (ctx: CommandExecutionContext) => CommandResult][] =
  [
    ["render-summary", handleRenderSummary],
    ["evaluate-checks", handleEvaluateChecks],
  ];
