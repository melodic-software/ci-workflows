import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  compileAutomationSchema,
  findRepoRoot,
} from "#shared/runtime/automation-schema.fixture.ts";
import { loadConfigStrict, parseAutomationConfig } from "./index.ts";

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
        ratchets: { maxInlineRunLines: 0, maxParams: 0 },
      },
      telemetry: { sink: "x" },
      secrets: { provider: "x" },
      workTracking: { provider: "x" },
      execution: { defaultHarness: "x" },
      pipeline: { executionMode: "x" },
      stages: {
        "work-triage": {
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
      "checks.ratchets.maxInlineRunLines | Expected integer >= 1 | invalid-integer",
      "checks.ratchets.maxParams | Expected integer >= 1 | invalid-integer",
      'telemetry.sink | Expected "step-summary", "jsonl-artifact", or "otlp-http" | invalid-enum',
      "secrets.provider | Unknown secrets provider | invalid-enum",
      "workTracking.provider | Unknown workTracking provider | invalid-enum",
      "execution.defaultHarness | Unknown harness id | invalid-enum",
      'pipeline.executionMode | Expected "parallel" or "sync" | invalid-enum',
      'stages.work-triage.mode | Invalid stage mode: found "x". Fix: use one of off, advisory, enforcing, deterministic, tiered, llm. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'stages.work-triage.effort | Invalid effort: found "x". Fix: use one of low, medium, high, xhigh. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'stages.work-triage.escalationEffort | Invalid effort: found "x". Fix: use one of low, medium, high, xhigh. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      "stages.work-triage.harness | Unknown harness | invalid-enum",
      'stages.work-triage.incremental.bogus | Unknown incremental option "bogus". Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-property',
      'stages.work-triage.semanticClassifier.bogus | Unknown configuration property "bogus". Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-property',
    ],
  );
});

test("checks and checks.ratchets take exactly the keys of the schema and reject others by name", () => {
  const schemaDirectory = path.join(findRepoRoot(), "schemas/v1");
  const readSchema = (file: string) =>
    JSON.parse(readFileSync(path.join(schemaDirectory, file), "utf8"));
  const rejectedKeys = (config: Readonly<Record<string, unknown>>) => {
    const outcome = parseAutomationConfig({ schemaVersion: 1, checks: config });
    return outcome.ok
      ? []
      : outcome.rejections
          .filter(({ code }) => code === "unknown-property")
          .map(({ path: rejected }) => rejected);
  };
  const withKeysOf = (properties: object, misspelled: string) =>
    Object.fromEntries(
      [...Object.keys(properties), misspelled].map((key) => [key, undefined]),
    );
  const { checks } = readSchema("automation.schema.json").properties;
  const ratchets = readSchema("ratchet-overrides.schema.json");
  assert.deepEqual(rejectedKeys(withKeysOf(checks.properties, "runCheck")), [
    "checks.runCheck",
  ]);
  assert.deepEqual(
    rejectedKeys({ ratchets: withKeysOf(ratchets.properties, "maxParam") }),
    ["checks.ratchets.maxParam"],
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
    execution: { stages: { checks: inherited } },
    stages: { checks: { maxMutants: 9 } },
  });
  assert.ok(outcome.ok);
  assert.equal(
    JSON.stringify(outcome.config.stages.checks),
    JSON.stringify({ enabled: true, ...inherited, maxMutants: 9 }),
  );
});

test("capabilities keep every setting they are given, leave a missing value out, and reject malformed entries", () => {
  const capabilities = {
    "recover-red-main": {
      enabled: false,
      allowedEffects: ["read-only", "comment"],
      activities: {
        "push-red-main-revert": { enabled: false, effect: "branch-push" },
        "open-red-main-revert-pr": { effect: "pull-request-write" },
      },
    },
    "run-checks": { enabled: true },
    explore: { allowedEffects: ["read-only"] },
  };
  const outcome = parseAutomationConfig({ schemaVersion: 1, capabilities });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.config.capabilities, capabilities);
  assert.deepEqual(rejectionsFor({ capabilities: [] }), [
    "capabilities | Expected capabilities to be an object | invalid-object",
  ]);
  assert.deepEqual(
    rejectionsFor({
      capabilities: { explore: true, "run-checks": { enabled: "false" } },
    }),
    [
      "capabilities.explore | Expected capability to be an object | invalid-object",
      "capabilities.run-checks.enabled | Expected boolean value | invalid-boolean",
    ],
  );
});

test("a capability and its activities take exactly the keys of the schema, and both reject a misspelled switch", () => {
  const { properties } = JSON.parse(
    readFileSync(
      path.join(findRepoRoot(), "schemas/v1/automation.schema.json"),
      "utf8",
    ),
  ).$defs.capabilityPolicy;
  const withCapability = (entry: object) => ({
    capabilities: { "recover-red-main": entry },
  });
  const withActivity = (entry: object) =>
    withCapability({ activities: { "push-red-main-revert": entry } });
  const everyKeyOf = (schemaProperties: object) =>
    Object.fromEntries(
      Object.keys(schemaProperties).map((key) => [key, undefined]),
    );
  for (const config of [
    withCapability(everyKeyOf(properties)),
    withActivity({
      ...everyKeyOf(properties.activities.additionalProperties.properties),
      effect: "branch-push",
    }),
  ]) {
    assert.ok(parseAutomationConfig({ schemaVersion: 1, ...config }).ok);
  }

  const validate = compileAutomationSchema();
  for (const [config, where, label] of [
    [
      withCapability({ enable: false }),
      "capabilities.recover-red-main",
      "capability property",
    ],
    [
      withActivity({ enable: false, effect: "branch-push" }),
      "capabilities.recover-red-main.activities.push-red-main-revert",
      "activity property",
    ],
  ] as const) {
    assert.deepEqual(rejectionsFor(config), [
      `${where}.enable | Unknown ${label} "enable". Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-property`,
    ]);
    assert.equal(validate({ schemaVersion: 1, ...config }), false);
  }
});

test("values the schema forbids are rejected by name instead of falling back to the default", () => {
  assert.deepEqual(
    rejectionsFor({
      checks: { customChecks: [{ id: "a", command: "b", mode: "enforce" }] },
      secrets: { credentialModes: "oauth-secret" },
      execution: { harnesses: ["claude-cod"], promptOverrides: { triage: 1 } },
      investigation: { enabled: "false" },
      implementation: { inlineRefine: true },
      simplification: { cadence: { kind: "x" }, trigger: "x" },
    }),
    [
      'checks.customChecks[0].mode | Expected "advisory" or "enforcing" | invalid-enum',
      "secrets.credentialModes | Expected credentialModes to be an object | invalid-object",
      'execution.harnesses | Unknown harness id "claude-cod" | invalid-enum',
      "execution.promptOverrides.triage | Expected string | invalid-string",
      "investigation.enabled | Expected boolean value | invalid-boolean",
      "implementation.inlineRefine | Expected inlineRefine to be an object, found true. Fix: write its settings in braces, as schemas/v1/automation.schema.json in melodic-software/ci-workflows names them. Not a fix: deleting it, because none of its settings then apply | invalid-object",
      'simplification.cadence.kind | Expected "commit-count", "merge-count", or "interval-hours" | invalid-enum',
      'simplification.trigger | Expected "pre-review", "post-merge-count", or "post-merge-interval" | invalid-enum',
    ],
  );
  assert.deepEqual(rejectionsFor({ simplification: { cadence: [] } }), [
    "simplification.cadence | Expected cadence to be an object | invalid-object",
  ]);
});

test("a configured implementation.inlineRefine.enabled reaches the resolved config", () => {
  const { implementation } = loadConfigStrict({
    schemaVersion: 1,
    implementation: { inlineRefine: { enabled: true } },
  });
  assert.deepEqual(implementation, { inlineRefine: { enabled: true } });
});

test("loadConfigStrict accepts every form of its input and still rejects a document with an option name", () => {
  const jsonText = JSON.stringify({ schemaVersion: 1 });
  assert.deepEqual(loadConfigStrict({ jsonText }), loadConfigStrict(jsonText));
  assert.equal(
    loadConfigStrict({ sourcePath: "x.json", env: {} }).policy.path,
    "x.json",
  );
  assert.throws(
    () => loadConfigStrict({ schemaVersion: 1, env: {} }),
    /Unknown top-level key "env"/u,
  );
});
