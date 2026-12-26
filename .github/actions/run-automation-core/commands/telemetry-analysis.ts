import process from "node:process";

import {
  buildTelemetrySummaryV1,
  type OtelEnrichmentCoverage,
  renderTelemetrySummaryReport,
  type SemanticClassifierCalibrationOptions,
  type TelemetrySampleExtended,
  validateTelemetrySummaryV1,
} from "#automation-core";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readOptionalPayload, writePrettyJsonFile } from "./shared.ts";
import {
  normalizeExtendedTelemetrySample,
  optionalFiniteNumber,
  stringField,
} from "./telemetry-helpers.ts";

function parseCalibrationOptions(raw: unknown): SemanticClassifierCalibrationOptions | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const maxEffectiveFpRate = optionalFiniteNumber(rec.maxEffectiveFpRate);
  const minResolvedFlaggedSamples = optionalFiniteNumber(rec.minResolvedFlaggedSamples);
  if (maxEffectiveFpRate === undefined && minResolvedFlaggedSamples === undefined) {
    return undefined;
  }
  return {
    ...(maxEffectiveFpRate === undefined ? {} : { maxEffectiveFpRate }),
    ...(minResolvedFlaggedSamples === undefined ? {} : { minResolvedFlaggedSamples }),
  };
}

function parseNonNegIntField(raw: unknown): number {
  const num = optionalFiniteNumber(raw);
  return num !== undefined && num >= 0 ? Math.trunc(num) : 0;
}

function parseOtelEnrichmentCoverage(raw: unknown): OtelEnrichmentCoverage | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const eligibleRuns = parseNonNegIntField(rec.eligibleRuns);
  if (eligibleRuns === 0 && optionalFiniteNumber(rec.eligibleRuns) === undefined) {
    return undefined;
  }
  return {
    eligibleRuns,
    enrichedRuns: parseNonNegIntField(rec.enrichedRuns),
    expiredOrMissingRuns: parseNonNegIntField(rec.expiredOrMissingRuns),
    unlistedRuns: parseNonNegIntField(rec.unlistedRuns),
    partialOrFailedRuns: parseNonNegIntField(rec.partialOrFailedRuns),
    listingError: typeof rec.listingError === "boolean" && rec.listingError,
    downloadedArtifacts: parseNonNegIntField(rec.downloadedArtifacts),
    capHit: typeof rec.capHit === "boolean" && rec.capHit,
  };
}

function handleAnalyzeTelemetry(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const nowMs = typeof ctx.now === "function" ? ctx.now() : Date.now();
  const lookbackRaw = optionalFiniteNumber(payload.lookbackDays) ?? 14;
  const lookbackDays = Math.max(1, Math.min(90, Math.trunc(lookbackRaw)));
  const endIso = stringField(payload.windowEndIso).trim() || new Date(nowMs).toISOString();
  const endMs = Date.parse(endIso);
  const windowEndMs = Number.isFinite(endMs) ? endMs : nowMs;
  const startIso =
    stringField(payload.windowStartIso).trim() ||
    new Date(windowEndMs - lookbackDays * 86_400_000).toISOString();

  const rawSamples = Array.isArray(payload.samples) ? payload.samples : [];
  const samples = rawSamples
    .map((entry, idx) => normalizeExtendedTelemetrySample(entry, `run-${idx + 1}`, "unknown"))
    .filter((item): item is TelemetrySampleExtended => item !== null);

  const repository =
    stringField(payload.repository).trim() || process.env.GITHUB_REPOSITORY || "unknown/repo";
  const traceparent = stringField(payload.traceparent, ctx.traceparent ?? "").trim();
  const calibrationOptions = parseCalibrationOptions(payload.calibrationOptions);
  const summary = buildTelemetrySummaryV1({
    samples,
    repository,
    generatedAt: stringField(payload.generatedAt).trim() || endIso,
    windowStartIso: startIso,
    windowEndIso: new Date(windowEndMs).toISOString(),
    lookbackDays,
    ...(traceparent === "" ? {} : { traceparent }),
    ...(calibrationOptions === undefined ? {} : { calibrationOptions }),
  });
  const check = validateTelemetrySummaryV1(summary);
  if (!check.ok) {
    throw new Error(`Invalid telemetry-summary.v1.json: ${check.errors.join("; ")}`);
  }
  const outputFile = stringField(payload.outputFile).trim();
  if (outputFile !== "") {
    writePrettyJsonFile(outputFile, summary);
  }
  const otelEnrichment = parseOtelEnrichmentCoverage(payload.otelEnrichment);
  return {
    outputs: {
      "result-json": JSON.stringify(summary),
      "runs-analyzed": String(summary.window.runsAnalyzed),
      "remediations-count": String(summary.remediations.length),
      "deployment-frequency": String(summary.dora.deploymentFrequencyPerDay),
      "rework-rate": String(summary.rework.reworkRate),
    },
    summaryMarkdown: renderTelemetrySummaryReport(summary, { otelEnrichment }),
  };
}

export const TELEMETRY_ANALYSIS_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["analyze-telemetry", handleAnalyzeTelemetry]];
