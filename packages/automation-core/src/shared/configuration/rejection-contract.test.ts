import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAutomationConfig } from "./index.ts";

function rejectionsFor(config: Readonly<Record<string, unknown>>): string[] {
  const outcome = parseAutomationConfig({ schemaVersion: 1, ...config });
  assert.equal(outcome.ok, false);
  return outcome.rejections.map(
    ({ path, message, code }) => `${path} | ${message} | ${code}`,
  );
}

test("invalid enum, boolean, and integer fields keep their exact rejection text and order", () => {
  assert.deepEqual(
    rejectionsFor({
      checks: {
        staticAnalysis: { mode: "x" },
        runChecks: { biome: "x" },
        codeql: { minRateLimitRemaining: -1 },
        prContract: { allowForks: "x" },
        ratchets: { inlineRunLines: 0, maxParams: 0, functionParams: 3 },
      },
      telemetry: { sink: "x" },
      secrets: { provider: "x" },
      workTracking: { provider: "x" },
      execution: { defaultHarness: "x" },
      pipeline: { executionMode: "x" },
      stages: {
        work: {
          mode: "x",
          effort: "x",
          escalationEffort: "x",
          harness: "x",
          incremental: { bogus: 1 },
          semanticClassifier: { bogus: 1 },
        },
      },
    }),
    [
      "checks.staticAnalysis.mode | Expected staticAnalysis mode to be auto, enforcing, or advisory | invalid-enum",
      "checks.runChecks.biome | Expected boolean value | invalid-boolean",
      "checks.codeql.minRateLimitRemaining | Expected integer >= 0 | invalid-integer",
      "checks.prContract.allowForks | Expected boolean value | invalid-boolean",
      "checks.ratchets.inlineRunLines | Expected integer >= 1 | invalid-integer",
      "checks.ratchets.maxParams | Expected integer >= 1 | invalid-integer",
      'telemetry.sink | Expected "step-summary", "jsonl-artifact", or "otlp-http" | invalid-enum',
      "secrets.provider | Unknown secrets provider | invalid-enum",
      "workTracking.provider | Unknown workTracking provider | invalid-enum",
      "execution.defaultHarness | Unknown harness id | invalid-enum",
      'pipeline.executionMode | Expected "parallel" or "sync" | invalid-enum',
      'stages.work.mode | Invalid stage mode "x" | invalid-enum',
      "stages.work.effort | Invalid effort | invalid-enum",
      "stages.work.escalationEffort | Invalid escalationEffort | invalid-enum",
      "stages.work.harness | Unknown harness | invalid-enum",
      'stages.work.incremental.bogus | Unknown incremental option "bogus" | unknown-property',
      'stages.work.semanticClassifier.bogus | Unknown configuration property "bogus" | unknown-property',
    ],
  );
});

test("stage policy inherits every execution stage field, in a stable key order", () => {
  const inherited = {
    mode: "advisory",
    escalateOn: ["schema"],
    skipPaths: ["docs/**"],
    setupCommand: "npm ci",
    coveringTestCommand: "npm test",
    mutateGlobs: ["src/**"],
    excludePaths: ["dist/**"],
    partitionRules: [{ paths: ["src/a/**"] }],
    maxMutants: 5,
    maxMutantsPerPartition: 2,
    timeoutMs: 2000,
    maxOpenIssues: 3,
    maxProposalsPerRun: 1,
    cadenceDays: 7,
    labels: ["x"],
    telemetrySummaryEnabled: false,
    telemetrySummaryPath: "out.md",
    sealPublicKey: "key",
  };
  const outcome = parseAutomationConfig({
    schemaVersion: 1,
    execution: { stages: { custom: inherited } },
    stages: { custom: { maxMutants: 9 } },
  });
  assert.ok(outcome.ok);
  assert.equal(
    JSON.stringify(outcome.config.stages.custom),
    JSON.stringify({ enabled: true, ...inherited, maxMutants: 9 }),
  );
});
