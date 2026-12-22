/**
 * Zero-LLM deterministic `analyze-telemetry` subcommand for `run-automation-core`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  buildTelemetrySummaryV1,
  renderTelemetrySummaryReport,
  type TelemetrySampleExtended,
  validateTelemetrySummaryV1,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readOptionalPayload } from "./shared.ts";
import {
  normalizeExtendedTelemetrySample,
  optionalFiniteNumber,
  stringField,
} from "./telemetry-helpers.ts";

function handleAnalyzeTelemetry(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const nowMs = typeof ctx.now === "function" ? ctx.now() : Date.now();
  const lookbackRaw = optionalFiniteNumber(payload.lookbackDays) ?? 14;
  const lookbackDays = Math.max(1, Math.min(90, Math.trunc(lookbackRaw)));
  const endIso =
    stringField(payload.windowEndIso).trim() || new Date(nowMs).toISOString();
  const endMs = Date.parse(endIso);
  const windowEndMs = Number.isFinite(endMs) ? endMs : nowMs;
  const startIso =
    stringField(payload.windowStartIso).trim() ||
    new Date(windowEndMs - lookbackDays * 86_400_000).toISOString();

  const rawSamples = Array.isArray(payload.samples) ? payload.samples : [];
  const samples = rawSamples
    .map((entry, idx) =>
      normalizeExtendedTelemetrySample(entry, `run-${idx + 1}`, "unknown"),
    )
    .filter((item): item is TelemetrySampleExtended => item !== null);

  const repository =
    stringField(payload.repository).trim() ||
    process.env.GITHUB_REPOSITORY ||
    "unknown/repo";
  const traceparent = stringField(
    payload.traceparent,
    ctx.traceparent ?? "",
  ).trim();
  const summary = buildTelemetrySummaryV1({
    samples,
    repository,
    generatedAt: stringField(payload.generatedAt).trim() || endIso,
    windowStartIso: startIso,
    windowEndIso: new Date(windowEndMs).toISOString(),
    lookbackDays,
    ...(traceparent !== "" ? { traceparent } : {}),
  });
  const check = validateTelemetrySummaryV1(summary);
  if (!check.ok) {
    throw new Error(
      `Invalid telemetry-summary.v1.json: ${check.errors.join("; ")}`,
    );
  }
  const outputFile = stringField(payload.outputFile).trim();
  if (outputFile !== "") {
    mkdirSync(path.dirname(outputFile), { recursive: true });
    writeFileSync(outputFile, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  const recurringHarnessStages = summary.stages.filter(
    (s) => (s.harnessProblemsTotal ?? 0) >= 2,
  );
  const recurringHarnessBody =
    recurringHarnessStages.length === 0
      ? ""
      : [
          `Recurring harness problems detected across ${recurringHarnessStages.length} stage(s) over the past ${summary.window.lookbackDays} day(s):`,
          "",
          ...recurringHarnessStages.flatMap((s) => [
            `- \`${s.stageId}\`: ${s.harnessProblemsTotal ?? 0} problem(s)`,
            ...(s.harnessProblems ?? [])
              .slice(0, 5)
              .map((problem) => `  - ${problem}`),
          ]),
        ].join("\n");
  return {
    outputs: {
      "result-json": JSON.stringify(summary),
      "runs-analyzed": String(summary.window.runsAnalyzed),
      "remediations-count": String(summary.remediations.length),
      "deployment-frequency": String(summary.dora.deploymentFrequencyPerDay),
      "change-failure-rate": String(summary.dora.changeFailureRate),
      "rework-rate": String(summary.rework.reworkRate),
      "harness-problems-total": String(
        summary.totals.harnessProblemsTotal ?? 0,
      ),
      "recurring-harness-problems-failed": String(
        recurringHarnessStages.length > 0,
      ),
      "recurring-harness-problems-body": recurringHarnessBody,
    },
    summaryMarkdown: renderTelemetrySummaryReport(summary),
  };
}

export const TELEMETRY_ANALYSIS_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["analyze-telemetry", handleAnalyzeTelemetry]];
