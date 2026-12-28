import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";
import { compileSchemaFromFile } from "#shared/runtime/index.ts";

import {
  aggregateHarnessProblems,
  buildTelemetrySummaryV1,
  renderTelemetrySummaryReport,
} from "./index.ts";

test("telemetry-summary aggregates harnessProblems and renders table in report", () => {
  const samples = [
    {
      runId: "1",
      stageId: "code-review",
      status: "fail" as const,
      durationMs: 1000,
      costUsd: 0.1,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      harnessProblems: ["context file missing for commit abcdef1234"],
      harnessProblemsCount: 1,
    },
    {
      runId: "2",
      stageId: "code-review",
      status: "fail" as const,
      durationMs: 1000,
      costUsd: 0.1,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      harnessProblems: ["context file missing for commit 9876543210"],
      harnessProblemsCount: 1,
    },
  ];
  const agg = aggregateHarnessProblems(samples);
  assert.equal(agg?.totalCount, 2);
  assert.equal(agg?.affectedRuns, 2);
  assert.equal(agg?.topProblems.length, 1);
  assert.equal(agg?.topProblems[0]?.count, 2);

  const summary = buildTelemetrySummaryV1({
    samples,
    repository: "melodic-software/ci-workflows",
    generatedAt: "2026-12-27T12:00:00Z",
    windowStartIso: "2026-12-13T12:00:00Z",
    windowEndIso: "2026-12-27T12:00:00Z",
    lookbackDays: 14,
  });
  assert.equal(summary.harnessProblems?.totalCount, 2);
  assert.ok(summary.remediations.some((r) => r.triggerMetric === "harnessProblems"));
  const validate = compileSchemaFromFile(
    path.join(findRepoRoot(), "schemas", "v1", "telemetry-summary.schema.json"),
  );
  assert.equal(validate(summary), true, JSON.stringify(validate.errors));
  const report = renderTelemetrySummaryReport(summary);
  assert.match(report, /\| code-review \| 2 \| context file missing for commit abcdef1234 \|/u);
  assert.match(report, /Harness Problems: 2 reported across 2 run\(s\)/u);
});

const partitionProblem = (partition: number) => `partition ${partition} diff missing`;

function harnessRemediations(runs: readonly (readonly [string, readonly string[]])[]) {
  const summary = buildTelemetrySummaryV1({
    samples: runs.map(([runId, harnessProblems]) => ({
      runId,
      stageId: "code-review",
      status: "pass" as const,
      durationMs: 1000,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      harnessProblems,
    })),
    repository: "melodic-software/ci-workflows",
    generatedAt: "2026-12-27T12:00:00Z",
    windowStartIso: "2026-12-13T12:00:00Z",
    windowEndIso: "2026-12-27T12:00:00Z",
    lookbackDays: 14,
  });
  return {
    totalCount: summary.harnessProblems?.totalCount,
    observed: summary.remediations
      .filter((entry) => entry.triggerMetric === "harnessProblems")
      .map((entry) => entry.observedValue),
  };
}

for (const [name, runs, totalCount, observed] of [
  ["five similar problems in one run", [["1", [1, 2, 3, 4, 5].map(partitionProblem)]], 5, []],
  [
    "similar problems in two samples of one run",
    [
      ["1", [partitionProblem(1)]],
      ["1", [partitionProblem(2)]],
    ],
    2,
    [],
  ],
  [
    "one similar problem in each of two runs",
    [
      ["1", [partitionProblem(1)]],
      ["2", [partitionProblem(2)]],
    ],
    2,
    [2],
  ],
] as const) {
  test(`harness problem recurrence counts runs for ${name}`, () => {
    assert.deepEqual(harnessRemediations(runs), { totalCount, observed });
  });
}
