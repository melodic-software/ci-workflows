import {
  escapeMarkdownTableCell,
  normalizeEmDashes,
  renderStickyCard,
} from "#shared/presentation/index.ts";

import type { TelemetrySummaryV1 } from "./telemetry-summary.ts";

export interface OtelEnrichmentCoverage {
  readonly eligibleRuns: number;
  readonly enrichedRuns: number;
  readonly expiredOrMissingRuns: number;
  readonly unlistedRuns: number;
  readonly partialOrFailedRuns: number;
  readonly listingError: boolean;
  readonly downloadedArtifacts: number;
  readonly capHit: boolean;
}

function formatOtelCoverageLine(coverage: OtelEnrichmentCoverage | undefined): string {
  if (!coverage || coverage.eligibleRuns <= 0) {
    return "";
  }
  const flags = [
    ...(coverage.capHit ? ["cap hit"] : []),
    ...(coverage.listingError ? ["listing error"] : []),
  ];
  const flagSuffix = flags.length > 0 ? `, ${flags.join(", ")}` : "";
  return `OTel Coverage: ${coverage.enrichedRuns}/${coverage.eligibleRuns} AI runs enriched (${coverage.downloadedArtifacts} artifacts; expired/missing=${coverage.expiredOrMissingRuns}, unlisted=${coverage.unlistedRuns}, partial/failed=${coverage.partialOrFailedRuns}${flagSuffix})`;
}

function buildStageTableMarkdown(summary: TelemetrySummaryV1): string {
  if (summary.stages.length === 0) {
    return "No stage runs recorded within the lookback window.";
  }
  const rows = summary.stages.map(
    (s) =>
      `| ${escapeMarkdownTableCell(s.stageId)} | ${s.runsTotal} | ${(s.failureRate * 100).toFixed(1)}% | ${s.p95DurationMs} ms | ${s.quotaStops}/${s.maxTurnsStops}/${s.timeoutStops} |`,
  );
  return [
    "| Stage | Runs | Fail Rate | P95 Duration | Quota / MaxTurns / Timeout |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...rows,
  ].join("\n");
}

function buildCalibrationTableMarkdown(summary: TelemetrySummaryV1): string {
  const cal = summary.semanticClassifierCalibration;
  if (!cal) {
    return "";
  }
  const formatPct = (value: number | null) =>
    value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
  const rows = cal.byAxis.map(
    (entry) =>
      `| ${escapeMarkdownTableCell(entry.axis)} | ${entry.resolvedFlaggedTotal} | ${entry.truePositives}/${entry.falsePositives} | ${entry.humanOverrideCount} | ${formatPct(entry.effectiveFalsePositiveRate)} | ${escapeMarkdownTableCell(entry.promotionStatus)} |`,
  );
  return [
    `Semantic Classifier Calibration (target FP < ${(cal.maxEffectiveFpRate * 100).toFixed(0)}%, min n=${cal.minResolvedFlaggedSamples})`,
    "",
    "| Axis | Resolved Flagged | TP / FP | Overrides | Eff. FP Rate | Promotion |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
    ...rows,
  ].join("\n");
}

function buildHarnessProblemsTableMarkdown(summary: TelemetrySummaryV1): string {
  const hp = summary.harnessProblems;
  if (!hp || hp.totalCount <= 0) {
    return "";
  }
  const header = `Harness Problems: ${hp.totalCount} reported across ${hp.affectedRuns} run(s)`;
  if (hp.topProblems.length === 0) {
    return header;
  }
  const rows = hp.topProblems
    .slice(0, 10)
    .map(
      (entry) =>
        `| ${escapeMarkdownTableCell(entry.stageId)} | ${entry.count} | ${escapeMarkdownTableCell(entry.summary)} |`,
    );
  return [header, "", "| Stage | Count | Problem |", "| --- | ---: | --- |", ...rows].join("\n");
}

function buildRemediationsLines(summary: TelemetrySummaryV1): readonly string[] {
  if (summary.remediations.length === 0) {
    return ["No deterministic remediation thresholds exceeded."];
  }
  return summary.remediations.map(
    (r) => `[${r.severity.toUpperCase()}] (${r.remediationKind}) ${r.stageId}: ${r.summary}`,
  );
}

export function renderTelemetrySummaryReport(
  summary: TelemetrySummaryV1,
  options?: { readonly otelEnrichment?: OtelEnrichmentCoverage | undefined },
): string {
  const hasCriticalOrHigh = summary.remediations.some(
    (r) => r.severity === "critical" || r.severity === "high",
  );
  const outcome = hasCriticalOrHigh
    ? "action-required"
    : summary.remediations.length > 0
      ? "warn"
      : "pass";
  const otelCoverageLine = formatOtelCoverageLine(options?.otelEnrichment);
  const overview = [
    `Window: ${summary.window.lookbackDays}d (${summary.window.runsAnalyzed} runs analyzed)`,
    `DORA: ${summary.dora.deploymentFrequencyPerDay}/day, Lead ${summary.dora.leadTimeMedianMs} ms, MTTR ${summary.dora.mttrMedianMs} ms`,
    `Rework: ${(summary.rework.reworkRate * 100).toFixed(1)}% (${summary.rework.unblockAttemptsTotal} unblock, ${summary.rework.fixupCommitsTotal} fixup)`,
    `Cost / Cache: $${summary.totals.totalCostUsd.toFixed(4)} (${(summary.totals.cacheHitRatio * 100).toFixed(1)}% cache hit)`,
    ...(otelCoverageLine === "" ? [] : [otelCoverageLine]),
  ].join("\n");
  const calibrationTable = buildCalibrationTableMarkdown(summary);
  const harnessProblemsTable = buildHarnessProblemsTableMarkdown(summary);
  const detailsSections = [overview, "", buildStageTableMarkdown(summary)];
  if (calibrationTable !== "") {
    detailsSections.push("", calibrationTable);
  }
  if (harnessProblemsTable !== "") {
    detailsSections.push("", harnessProblemsTable);
  }
  const detailsBody = detailsSections.join("\n");
  return normalizeEmDashes(
    renderStickyCard({
      capability: "analyze-telemetry",
      heading: "Analyze Repository Telemetry",
      outcome,
      summary: `${summary.window.runsAnalyzed} run(s) across ${summary.window.lookbackDays}d; ${summary.remediations.length} remediation candidate(s)`,
      meta: {
        lookbackDays: summary.window.lookbackDays,
        runsAnalyzed: summary.window.runsAnalyzed,
        remediations: summary.remediations.length,
      },
      bulletItems: buildRemediationsLines(summary),
      detailsSummary: "Telemetry DORA, Rework, and Per-Stage KPIs",
      detailsBody,
    }),
  );
}
