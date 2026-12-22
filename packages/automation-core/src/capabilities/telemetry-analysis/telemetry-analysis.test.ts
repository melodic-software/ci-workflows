import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import {
  buildTelemetrySummaryV1,
  classifyTelemetryRemediation,
  computeDoraMetrics,
  computeKpiRollup,
  computePerStageKpis,
  computeReworkMetrics,
  formatKpiRollupNdjson,
  renderKpiRollupMarkdown,
  renderTelemetrySummaryReport,
  validateTelemetrySummaryV1,
} from "./index.ts";

const require = createRequire(import.meta.url);
const Ajv2020 = require("ajv/dist/2020.js") as new (
  opts?: object,
) => {
  compile: (schema: object) => {
    (data: unknown): boolean;
    errors?: readonly unknown[] | null;
  };
};
const addFormats = require("ajv-formats") as (ajv: object) => void;

const REPO_ROOT = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
);

test("telemetry analysis computes DORA, rework, cost, and P95 metrics purely", () => {
  const samples = [
    {
      runId: "r1",
      stageId: "work-implementation",
      status: "pass" as const,
      durationMs: 1200,
      costUsd: 0.25,
      inputTokens: 1000,
      outputTokens: 300,
      cacheReadTokens: 200,
      mergedDeployment: true,
      changeFailed: false,
      leadTimeMs: 4000,
      fixupCommitCount: 0,
    },
    {
      runId: "r2",
      stageId: "pull-request-unblocking",
      status: "fail" as const,
      durationMs: 2500,
      costUsd: 0.4,
      inputTokens: 1500,
      outputTokens: 500,
      cacheReadTokens: 0,
      mergedDeployment: true,
      changeFailed: true,
      leadTimeMs: 8000,
      recoveryTimeMs: 1800,
      unblockAttempt: true,
      fixupCommitCount: 2,
    },
  ];

  const dora = computeDoraMetrics(samples);
  assert.equal(dora.mergedDeployments, 2);
  assert.equal(dora.leadTimeMedianMs, 6000);
  assert.equal(dora.changeFailureRate, 0.5);
  assert.equal(dora.mttrMedianMs, 1800);

  const rework = computeReworkMetrics(samples);
  assert.equal(rework.reworkRate, 0.5);
  assert.equal(rework.unblockAttemptsTotal, 1);
  assert.equal(rework.fixupCommitsTotal, 2);

  const rollup = computeKpiRollup(samples, {
    startIso: "2026-12-13T00:00:00Z",
    endIso: "2026-12-13T23:59:59Z",
  });
  assert.equal(rollup.runsTotal, 2);
  assert.equal(rollup.totalCostUsd, 0.65);
  assert.equal(rollup.p95DurationMs, 2500);

  const ndjson = formatKpiRollupNdjson(rollup);
  assert.ok(ndjson.endsWith("\n"));
  assert.equal(JSON.parse(ndjson).runsTotal, 2);

  const md = renderKpiRollupMarkdown(rollup);
  assert.match(md, /Change Failure Rate \| 50\.0%/);
});

test("buildTelemetrySummaryV1 emits schema-valid telemetry-summary.v1.json and deterministic remediations", () => {
  const samples = [
    {
      runId: "r1",
      stageId: "work-implementation",
      status: "fail" as const,
      durationMs: 5000,
      costUsd: 0.5,
      inputTokens: 4000,
      outputTokens: 900,
      cacheReadTokens: 1000,
      failureClass: "max-turns",
      stopReason: "max-turns",
      mergedDeployment: true,
      changeFailed: true,
      leadTimeMs: 12000,
      recoveryTimeMs: 3600,
      unblockAttempt: true,
      fixupCommitCount: 1,
    },
    {
      runId: "r2",
      stageId: "work-implementation",
      status: "fail" as const,
      durationMs: 4200,
      costUsd: 0.4,
      inputTokens: 3000,
      outputTokens: 800,
      cacheReadTokens: 1000,
      failureClass: "max-turns",
      stopReason: "max-turns",
      harnessProblemsCount: 2,
      harnessProblems: [
        "sandbox blocked git status",
        "missing .automation-context/context.json",
      ],
    },
    {
      runId: "r3",
      stageId: "work-implementation",
      status: "fail" as const,
      durationMs: 2100,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      failureClass: "rate-limit",
      handoffReason: "limit-stop",
    },
    {
      runId: "r4",
      stageId: "review-pull-request",
      status: "fail" as const,
      durationMs: 1800,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      failureClass: "auth",
      stopReason: "auth-failed",
    },
    {
      runId: "r5",
      stageId: "work-triage",
      status: "hold" as const,
      durationMs: 800,
      costUsd: 0.05,
      inputTokens: 500,
      outputTokens: 150,
      cacheReadTokens: 500,
    },
    {
      runId: "r6",
      stageId: "work-triage",
      status: "hold" as const,
      durationMs: 900,
      costUsd: 0.05,
      inputTokens: 500,
      outputTokens: 150,
      cacheReadTokens: 500,
    },
  ];

  const stages = computePerStageKpis(samples);
  assert.equal(stages[0]?.stageId, "work-implementation");
  assert.equal(stages[0]?.maxTurnsStops, 2);

  const summary = buildTelemetrySummaryV1({
    samples,
    repository: "melodic-software/ci-workflows",
    generatedAt: "2026-12-13T18:00:00Z",
    windowStartIso: "2026-11-29T18:00:00Z",
    windowEndIso: "2026-12-13T18:00:00Z",
    lookbackDays: 14,
    traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
  });

  const runtimeCheck = validateTelemetrySummaryV1(summary);
  assert.equal(runtimeCheck.ok, true, runtimeCheck.errors.join("\n"));

  const schema = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, "schemas", "v1", "telemetry-summary.schema.json"),
      "utf8",
    ),
  ) as object;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  const valid = validate(summary);
  assert.equal(valid, true, JSON.stringify(validate.errors));

  const kinds = new Set(summary.remediations.map((r) => r.remediationKind));
  assert.ok(kinds.has("harness-fix"));
  assert.equal(kinds.has("skill-edit"), false);
  assert.ok(kinds.has("regression-test"));
  assert.ok(kinds.has("deterministic-check"));
  assert.ok(kinds.has("human-policy"));

  const maxTurnsRem = summary.remediations.find(
    (r) => r.triggerMetric === "maxTurnsStops",
  );
  assert.equal(maxTurnsRem?.remediationKind, "harness-fix");
  assert.match(maxTurnsRem?.summary ?? "", /maxTurns is undersized/u);

  const harnessProblemsRem = summary.remediations.find(
    (r) => r.triggerMetric === "harnessProblemsTotal",
  );
  assert.equal(harnessProblemsRem?.remediationKind, "harness-fix");
  assert.equal(harnessProblemsRem?.observedValue, 2);
  assert.equal(summary.totals.harnessProblemsTotal, 2);
  assert.equal(summary.stages[0]?.harnessProblemsTotal, 2);
  assert.deepEqual(summary.stages[0]?.harnessProblems, [
    "sandbox blocked git status",
    "missing .automation-context/context.json",
  ]);

  const rendered = renderTelemetrySummaryReport(summary);
  assert.match(rendered, /<!-- automation-analyze-telemetry -->/);
  assert.match(rendered, /<details open>/);

  const emptySummary = buildTelemetrySummaryV1({
    samples: [],
    repository: "melodic-software/ci-workflows",
    generatedAt: "2026-12-13T18:00:00Z",
    windowStartIso: "2026-11-29T18:00:00Z",
    windowEndIso: "2026-12-13T18:00:00Z",
    lookbackDays: 14,
  });
  assert.equal(validate(emptySummary), true);
  assert.match(renderTelemetrySummaryReport(emptySummary), /<details>/);
  assert.equal(
    classifyTelemetryRemediation({
      stages: [],
      dora: emptySummary.dora,
      rework: emptySummary.rework,
      holdCount: 0,
    }).length,
    0,
  );
});
