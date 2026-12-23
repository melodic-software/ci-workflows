import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { compileSchemaFromFile } from "#shared/runtime/index.ts";
import {
  buildTelemetrySummaryV1,
  computeSemanticClassifierCalibration,
} from "../src/capabilities/telemetry-analysis/index.ts";

const SCHEMAS_DIR = path.resolve(
  import.meta.dirname,
  "../../..",
  "schemas",
  "v1",
);
const compile = (file: string) =>
  compileSchemaFromFile(path.join(SCHEMAS_DIR, file));

test("every published v1 schema compiles", () => {
  const files = readdirSync(SCHEMAS_DIR);
  assert.ok(files.length > 0);
  for (const file of files) assert.doesNotThrow(() => compile(file), file);
});

test("a telemetry summary may carry reverts, latency, review rounds and eval baselines", () => {
  const validate = compile("telemetry-summary.schema.json");
  const produced = buildTelemetrySummaryV1({
    samples: [],
    repository: "acme/web",
    generatedAt: "2026-12-13T18:00:00Z",
    windowStartIso: "2026-11-29T18:00:00Z",
    windowEndIso: "2026-12-13T18:00:00Z",
    lookbackDays: 14,
  });
  const phase = { count: 2, p50Ms: 600_000, p90Ms: 1_200_000 };
  const pending = { count: 0, p50Ms: null, p90Ms: null };
  const extended = {
    ...produced,
    rework: {
      ...produced.rework,
      explicitReverts: 1,
      labeledReverts: 0,
      silentReverts: 1,
      revertRatePer1k: 1250.5,
      fixForwardMerges: 3,
      fixForwardRate: 0.25,
    },
    devexLatency: {
      pushToApprovalMs: phase,
      approvalToMergeMs: phase,
      mergeToReleaseMs: pending,
      pendingReleaseCount: 2,
    },
    reviewRounds: {
      prCount: 5,
      reviewRoundsP50: 3,
      reviewRoundsP95: 8,
      maxReviewRounds: 8,
    },
    evalBaselines: {
      recall: 0.77,
      precision: null,
      baselinePass: false,
      casesEvaluated: 100,
      lastRunAt: null,
      runCount: 2,
      failingSuites: 1,
    },
    semanticClassifierCalibration: computeSemanticClassifierCalibration([
      {
        axis: "security-critical",
        mode: "advisory",
        verdictStatus: "advisory-hold",
        resolution: "human-changes-requested",
      },
    ]),
  };

  for (const [name, summary, expected] of [
    ["produced", produced, true],
    ["extended", extended, true],
    [
      "fractional revert count",
      { ...extended, rework: { ...extended.rework, silentReverts: 0.5 } },
      false,
    ],
    [
      "fix-forward rate above one",
      { ...extended, rework: { ...extended.rework, fixForwardRate: 1.5 } },
      false,
    ],
    [
      "latency phase missing",
      { ...extended, devexLatency: { pushToApprovalMs: phase } },
      false,
    ],
    ["review rounds empty", { ...extended, reviewRounds: {} }, false],
    [
      "recall above one",
      { ...extended, evalBaselines: { ...extended.evalBaselines, recall: 2 } },
      false,
    ],
    [
      "classifier calibration invalid FP rate above one",
      {
        ...extended,
        semanticClassifierCalibration: {
          ...extended.semanticClassifierCalibration,
          effectiveFalsePositiveRate: 1.2,
        },
      },
      false,
    ],
    [
      "classifier calibration invalid axis in readyAxes",
      {
        ...extended,
        semanticClassifierCalibration: {
          ...extended.semanticClassifierCalibration,
          readyAxes: ["not-an-axis"],
        },
      },
      false,
    ],
  ] as const) {
    assert.equal(
      validate(summary),
      expected,
      `${name}: ${JSON.stringify(validate.errors)}`,
    );
  }
});
