import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";
import { compileSchemaFromFile } from "#shared/runtime/index.ts";

import {
  buildTelemetrySummaryV1,
  computeKpiRollup,
  computeSemanticClassifierCalibration,
  DEFAULT_MIN_CALIBRATION_SAMPLES,
  DEFAULT_TRICORDER_MAX_FP_RATE,
  parseSemanticClassifierCalibrationSample,
  renderKpiRollupMarkdown,
  renderTelemetrySummaryReport,
  type SemanticClassifierCalibrationSample,
  validateTelemetrySummaryV1,
} from "./index.ts";

test("computeSemanticClassifierCalibration measures per-axis Tricorder <5% effective FP rate and promotion readiness", () => {
  assert.equal(DEFAULT_TRICORDER_MAX_FP_RATE, 0.05);
  assert.equal(DEFAULT_MIN_CALIBRATION_SAMPLES, 20);

  const empty = computeSemanticClassifierCalibration([]);
  assert.equal(empty.evaluatedTotal, 0);
  assert.equal(empty.effectiveFalsePositiveRate, null);
  assert.equal(empty.precision, null);
  assert.equal(empty.recall, null);
  assert.equal(empty.overallWithinThreshold, null);
  assert.deepEqual(empty.readyAxes, []);
  assert.deepEqual(empty.blockedAxes, []);
  assert.deepEqual(
    empty.byAxis.map((entry) => entry.axis),
    ["intent-change", "design-change", "security-critical", "cost-risk"],
  );
  assert.ok(empty.byAxis.every((entry) => entry.promotionStatus === "insufficient-data"));

  const makeFlagged = (
    axis: SemanticClassifierCalibrationSample["axis"],
    resolution: SemanticClassifierCalibrationSample["resolution"],
    verdictStatus: "advisory-hold" | "hold" = "advisory-hold",
  ): SemanticClassifierCalibrationSample => ({
    axis,
    mode: verdictStatus === "hold" ? "enforcing" : "advisory",
    verdictStatus,
    resolution,
    confidence: 0.85,
  });

  const samples: SemanticClassifierCalibrationSample[] = [
    ...Array.from({ length: 18 }, () =>
      makeFlagged("security-critical", "human-changes-requested"),
    ),
    makeFlagged("security-critical", "closed-rejected"),
    makeFlagged("security-critical", "reverted-or-incident"),
    makeFlagged("security-critical", "human-override"),
    makeFlagged("security-critical", "pending"),
    ...Array.from({ length: 19 }, () => makeFlagged("cost-risk", "human-changes-requested")),
    makeFlagged("cost-risk", "merged-clean"),
    ...Array.from({ length: 19 }, () => makeFlagged("design-change", "human-changes-requested")),
    {
      axis: "intent-change",
      mode: "advisory",
      verdictStatus: "pass",
      resolution: "merged-clean",
    },
    {
      axis: "intent-change",
      mode: "advisory",
      verdictStatus: "pass",
      resolution: "reverted-or-incident",
    },
    {
      axis: "none",
      mode: "off",
      verdictStatus: "skip",
      resolution: "merged-clean",
    },
    {
      axis: "none",
      mode: "advisory",
      verdictStatus: "pass",
      resolution: "merged-clean",
    },
  ];

  const summary = computeSemanticClassifierCalibration(samples);
  assert.equal(summary.skippedTotal, 1);
  assert.equal(summary.evaluatedTotal, 64);
  assert.equal(summary.pendingTotal, 1);
  assert.equal(summary.resolvedFlaggedTotal, 60);
  assert.equal(summary.truePositives, 58);
  assert.equal(summary.falsePositives, 2);
  assert.equal(summary.trueNegatives, 2);
  assert.equal(summary.falseNegatives, 1);
  assert.equal(summary.humanOverrideCount, 1);
  assert.equal(summary.effectiveFalsePositiveRate, 0.0333);
  assert.equal(summary.precision, 0.9667);
  assert.equal(summary.recall, 0.9831);
  assert.equal(summary.overallWithinThreshold, true);
  assert.deepEqual(summary.readyAxes, ["security-critical"]);
  assert.deepEqual(summary.blockedAxes, ["cost-risk"]);

  const sec = summary.byAxis.find((a) => a.axis === "security-critical");
  assert.equal(sec?.promotionStatus, "ready-for-enforcing");
  assert.equal(sec?.effectiveFalsePositiveRate, 0.0476);
  assert.equal(sec?.humanOverrideCount, 1);
  assert.equal(sec?.pendingTotal, 1);

  const cost = summary.byAxis.find((a) => a.axis === "cost-risk");
  assert.equal(cost?.promotionStatus, "hold-advisory");
  assert.equal(cost?.effectiveFalsePositiveRate, 0.05);

  const design = summary.byAxis.find((a) => a.axis === "design-change");
  assert.equal(design?.promotionStatus, "insufficient-data");
  assert.equal(design?.effectiveFalsePositiveRate, 0);

  const intent = summary.byAxis.find((a) => a.axis === "intent-change");
  assert.equal(intent?.trueNegatives, 1);
  assert.equal(intent?.falseNegatives, 1);
  assert.equal(intent?.recall, 0);
  assert.equal(intent?.effectiveFalsePositiveRate, null);

  assert.equal(
    parseSemanticClassifierCalibrationSample({
      axis: "cost-risk",
      mode: "advisory",
      verdictStatus: "advisory-hold",
      resolution: "human-override",
      confidence: 0.9,
      prNumber: 42,
    })?.prNumber,
    42,
  );
  for (const invalid of [
    null,
    [],
    {
      axis: "unknown-axis",
      mode: "advisory",
      verdictStatus: "advisory-hold",
      resolution: "merged-clean",
    },
    {
      axis: "cost-risk",
      mode: "bogus",
      verdictStatus: "advisory-hold",
      resolution: "merged-clean",
    },
    {
      axis: "cost-risk",
      mode: "advisory",
      verdictStatus: "advisory-hold",
      resolution: "unknown-outcome",
    },
  ]) {
    assert.equal(parseSemanticClassifierCalibrationSample(invalid), null);
  }
});

test("computeKpiRollup and buildTelemetrySummaryV1 integrate Tricorder calibration, schema validation, remediations, and Markdown reports", () => {
  const baseRun = {
    stageId: "merge-risk-classifier",
    status: "pass" as const,
    durationMs: 1200,
    costUsd: 0.02,
    inputTokens: 800,
    outputTokens: 120,
    cacheReadTokens: 400,
  };
  const samples = [
    ...Array.from({ length: 4 }, (_, idx) => ({
      ...baseRun,
      runId: `r-tp-${idx}`,
      semanticClassifier: {
        axis: "cost-risk" as const,
        mode: "advisory" as const,
        verdictStatus: "advisory-hold" as const,
        resolution: "human-changes-requested" as const,
      },
    })),
    {
      ...baseRun,
      runId: "r-fp-1",
      semanticClassifier: {
        axis: "cost-risk" as const,
        mode: "advisory" as const,
        verdictStatus: "advisory-hold" as const,
        resolution: "human-override" as const,
      },
    },
  ];

  const rollup = computeKpiRollup(samples, {
    calibrationOptions: {
      maxEffectiveFpRate: 0.05,
      minResolvedFlaggedSamples: 5,
    },
  });
  assert.equal(rollup.semanticClassifierCalibration?.effectiveFalsePositiveRate, 0.2);
  assert.deepEqual(rollup.semanticClassifierCalibration?.blockedAxes, ["cost-risk"]);
  assert.match(
    renderKpiRollupMarkdown(rollup),
    /Classifier Effective FP Rate \| 20\.0% \(1\/5, target <5%\)/u,
  );

  const summary = buildTelemetrySummaryV1({
    samples,
    repository: "melodic-software/ci-workflows",
    generatedAt: "2026-12-23T18:00:00Z",
    windowStartIso: "2026-12-09T18:00:00Z",
    windowEndIso: "2026-12-23T18:00:00Z",
    lookbackDays: 14,
    calibrationOptions: {
      maxEffectiveFpRate: 0.05,
      minResolvedFlaggedSamples: 5,
    },
  });

  const runtimeCheck = validateTelemetrySummaryV1(summary);
  assert.equal(runtimeCheck.ok, true, runtimeCheck.errors.join("\n"));

  const validate = compileSchemaFromFile(
    path.join(findRepoRoot(), "schemas", "v1", "telemetry-summary.schema.json"),
  );
  assert.equal(validate(summary), true, JSON.stringify(validate.errors));

  const fpRem = summary.remediations.find((r) => r.id === "rem-classifier-fp-cost-risk");
  assert.equal(fpRem?.remediationKind, "human-policy");
  assert.equal(fpRem?.severity, "high");
  assert.equal(fpRem?.triggerMetric, "effectiveFalsePositiveRate");
  assert.equal(fpRem?.observedValue, 0.2);
  assert.equal(fpRem?.thresholdValue, 0.05);

  const report = renderTelemetrySummaryReport(summary);
  assert.match(report, /Semantic Classifier Calibration \(target FP < 5%, min n=5\)/u);
  assert.match(report, /\| cost-risk \| 5 \| 4\/1 \| 1 \| 20\.0% \| hold-advisory \|/u);
  assert.doesNotMatch(report, /OTel Coverage:/u);

  const reportWithCoverage = renderTelemetrySummaryReport(summary, {
    otelEnrichment: {
      eligibleRuns: 10,
      enrichedRuns: 7,
      expiredOrMissingRuns: 1,
      unlistedRuns: 1,
      partialOrFailedRuns: 1,
      listingError: false,
      downloadedArtifacts: 22,
      capHit: true,
    },
  });
  assert.match(
    reportWithCoverage,
    /OTel Coverage: 7\/10 AI runs enriched \(22 artifacts; expired\/missing=1, unlisted=1, partial\/failed=1, cap hit\)/u,
  );
});
