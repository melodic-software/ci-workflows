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
  return outcome.rejections.map(({ path, message, code }) => `${path} | ${message} | ${code}`);
}

test("invalid enum, boolean, and integer fields keep their exact rejection text and order", () => {
  assert.deepEqual(
    rejectionsFor({
      checks: {
        staticAnalysis: { mode: "x", tools: { ruff: { enabled: "x" } } },
        runChecks: { biome: "x" },
        codeql: { minRateLimitRemaining: -1 },
        prContract: { allowForks: "x" },
      },
      telemetry: { sink: "x" },
      secrets: { provider: "x" },
      workTracking: { provider: "x" },
      execution: {
        defaultHarness: "x",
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
      },
      pipeline: { executionMode: "x" },
    }),
    [
      'checks.staticAnalysis.mode | Invalid static analysis mode: found "x". Fix: use one of auto, enforcing, advisory. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'checks.staticAnalysis.tools.ruff.enabled | Expected true or false, found "x". Fix: write true without quotes, and correct what the check reports. Not a fix: false without its reason | invalid-boolean',
      'checks.runChecks.biome | Expected true or false, found "x". Fix: write true without quotes, and correct what the check reports. Not a fix: false without its reason | invalid-boolean',
      "checks.codeql.minRateLimitRemaining | Expected integer >= 0 | invalid-integer",
      'checks.prContract.allowForks | Expected true or false, found "x". Fix: write true or false without quotes. Not a fix: deleting the setting, because the default then applies | invalid-boolean',
      'telemetry.sink | Invalid telemetry sink: found "x". Fix: use one of step-summary, jsonl-artifact, otlp-http. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'secrets.provider | Invalid secrets provider: found "x". Fix: use one of oidc-token-broker, vault-exec, custom-command, env. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'workTracking.provider | Invalid work tracking provider: found "x". Fix: use one of github-issues, linear, jira, azure-devops, custom. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'execution.defaultHarness | Invalid harness: found "x". Fix: use one of claude-code. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'execution.stages.work-triage.mode | Invalid stage mode: found "x". Fix: use one of off, advisory, enforcing, deterministic, tiered, llm. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'execution.stages.work-triage.effort | Invalid effort: found "x". Fix: use one of low, medium, high, xhigh. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'execution.stages.work-triage.escalationEffort | Invalid effort: found "x". Fix: use one of low, medium, high, xhigh. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'execution.stages.work-triage.harness | Invalid harness: found "x". Fix: use one of claude-code. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'execution.stages.work-triage.incremental.bogus | Unknown incremental option "bogus". Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-property',
      'execution.stages.work-triage.semanticClassifier.bogus | Unknown configuration property "bogus". Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-property',
      'pipeline.executionMode | Invalid execution mode: found "x". Fix: use one of parallel, sync. Not a fix: deleting the setting, because the default then applies | invalid-enum',
    ],
  );
});

test("every checks setting takes the keys of the schema and rejects a value of another type by name", () => {
  const { $defs } = JSON.parse(
    readFileSync(path.join(findRepoRoot(), "schemas/v1/automation.schema.json"), "utf8"),
  );
  for (const [section, definition] of [
    ["runChecks", "runChecksConfig"],
    ["codeql", "codeqlConfig"],
    ["prContract", "prContractConfig"],
  ] as const) {
    const keys = Object.keys($defs[definition].properties);
    const rejected = rejectionsFor({
      checks: { [section]: Object.fromEntries([...keys, "bogus"].map((key) => [key, null])) },
    });
    assert.deepEqual(
      rejected.map((line) => line.split(" | ")[0]),
      [...keys, "bogus"].map((key) => `checks.${section}.${key}`),
    );
    assert.equal(rejected.filter((line) => line.endsWith("| unknown-property")).length, 1);
  }
  assert.deepEqual(
    rejectionsFor({
      checks: {
        runChecks: {
          typos: "x",
          biomeIncludePlugins: {},
          ruff: {},
          ruffMode: "x",
          maxFileLinesMode: "advisory",
          commentLintScope: "x",
          typosPaths: 1,
          commentLintMaxFindings: 1.5,
          shellGlobs: [""],
        },
        codeql: { maxAgeDays: 0, bogus: 1 },
        prContract: { linkageMode: "x", holdLabel: " ", rateLimitWaitSeconds: 3601, bogus: 1 },
      },
    }),
    [
      'checks.runChecks.typos | Expected true or false, found "x". Fix: write true without quotes, and correct what the check reports. Not a fix: false without its reason | invalid-boolean',
      "checks.runChecks.biomeIncludePlugins | Expected true or false, found {}. Fix: write true or false without quotes. Not a fix: deleting the setting, because the default then applies | invalid-boolean",
      "checks.runChecks.ruff | Expected true or false. Fix: write the object under this tool's name in checks.staticAnalysis.tools, and delete this setting. Not a fix: false without its reason | invalid-boolean",
      'checks.runChecks.ruffMode | Invalid check mode: found "x". Fix: use one of auto, enforcing, advisory. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'checks.runChecks.maxFileLinesMode | Invalid line cap mode: found "advisory". Fix: use one of auto, enforcing. Not a fix: turning maxFileLines off, because the line cap blocks in every repository | invalid-enum',
      'checks.runChecks.commentLintScope | Expected "diff" or "repo" | invalid-enum',
      "checks.runChecks.typosPaths | Expected string | invalid-string",
      "checks.runChecks.commentLintMaxFindings | Expected a whole number of 0 or more. Fix: write the highest number of comment findings that a full run may have. Not a fix: raising it to pass new findings | invalid-integer",
      "checks.runChecks.shellGlobs | Expected string or array of distinct non-empty strings | invalid-string-or-array",
      "checks.codeql.maxAgeDays | Expected positive number | invalid-number",
      'checks.codeql.bogus | Unknown codeql property "bogus". Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-property',
      'checks.prContract.linkageMode | Expected "advisory" or "enforce" or "off" | invalid-enum',
      'checks.prContract.holdLabel | Expected text with at least one character that is not a space, found " ". Fix: write it in that form. Not a fix: deleting the setting, because the default then applies | invalid-string',
      "checks.prContract.rateLimitWaitSeconds | Expected integer from 0 to 3600 | invalid-integer",
      'checks.prContract.bogus | Unknown prContract property "bogus". Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-property',
    ],
  );
});

test("checks takes exactly the keys of the schema and rejects others by name", () => {
  const { checks } = JSON.parse(
    readFileSync(path.join(findRepoRoot(), "schemas/v1/automation.schema.json"), "utf8"),
  ).properties;
  const outcome = parseAutomationConfig({
    schemaVersion: 1,
    checks: Object.fromEntries(
      [...Object.keys(checks.properties), "runCheck"].map((key) => [key, undefined]),
    ),
  });
  assert.equal(outcome.ok, false);
  assert.deepEqual(
    outcome.rejections.map(({ path: rejected, code }) => [rejected, code]),
    [["checks.runCheck", "unknown-property"]],
  );
});

test("the loader leaves checks.ratchets to the ratchet engine: it neither validates nor resolves it", () => {
  const outcome = parseAutomationConfig({
    schemaVersion: 1,
    checks: { ratchets: { maxParams: 0, futureRatchet: true } },
  });
  assert.ok(outcome.ok);
  assert.equal("ratchets" in outcome.config.checks, false);
});

test("stage policy inherits every execution stage field, in a stable key order", () => {
  const inherited = {
    mode: "advisory",
    escalateOn: ["schema"],
    skipPaths: ["docs/**"],
  };
  const outcome = parseAutomationConfig({
    schemaVersion: 1,
    execution: { stages: { checks: inherited } },
    stages: { checks: { skipPaths: ["src/**"] } },
  });
  assert.ok(outcome.ok);
  assert.equal(
    JSON.stringify(outcome.config.stages.checks),
    JSON.stringify({ enabled: true, ...inherited, skipPaths: ["src/**"] }),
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
      'capabilities.run-checks.enabled | Expected true or false, found "false". Fix: write true or false without quotes. Not a fix: deleting the setting, because the default then applies | invalid-boolean',
    ],
  );
});

test("a capability and its activities take exactly the keys of the schema, and both reject a misspelled switch", () => {
  const { properties } = JSON.parse(
    readFileSync(path.join(findRepoRoot(), "schemas/v1/automation.schema.json"), "utf8"),
  ).$defs.capabilityPolicy;
  const withCapability = (entry: object) => ({
    capabilities: { "recover-red-main": entry },
  });
  const withActivity = (entry: object) =>
    withCapability({ activities: { "push-red-main-revert": entry } });
  const everyKeyOf = (schemaProperties: object) =>
    Object.fromEntries(Object.keys(schemaProperties).map((key) => [key, undefined]));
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
    [withCapability({ enable: false }), "capabilities.recover-red-main", "capability property"],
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
      secrets: { credentialModes: { github: "oauth" }, envMapping: ["A"] },
      execution: { harnesses: ["claude-cod"], promptOverrides: { triage: 1 } },
      investigation: { enabled: "false" },
      implementation: { inlineRefine: true },
      simplification: { cadence: { kind: "x" }, trigger: "x" },
    }),
    [
      'checks.customChecks[0].mode | Invalid custom check mode: found "enforce". Fix: use one of advisory, enforcing. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'secrets.credentialModes.github | Invalid credential mode: found "oauth". Fix: use one of oauth-secret, local-session, metered-api-key, self-hosted-none. Not a fix: a placeholder, or deleting an entry that is in use | invalid-enum',
      'secrets.envMapping | Expected names with their texts, found ["A"]. Fix: write it as {"name": "text"}. Not a fix: deleting the setting, because the default then applies | invalid-object',
      'execution.harnesses[0] | Invalid harness: found "claude-cod". Fix: use one of claude-code. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      "execution.promptOverrides.triage | Expected text with at least one character that is not a space, found 1. Fix: write it in that form. Not a fix: a placeholder, or deleting an entry that is in use | invalid-string",
      'investigation.enabled | Expected true or false, found "false". Fix: write true or false without quotes. Not a fix: deleting the setting, because the default then applies | invalid-boolean',
      "implementation.inlineRefine | Expected inlineRefine to be an object, found true. Fix: write its settings in braces, as schemas/v1/automation.schema.json in melodic-software/ci-workflows names them. Not a fix: deleting it, because none of its settings then apply | invalid-object",
      'simplification.cadence.kind | Invalid cadence kind: found "x". Fix: use one of commit-count, merge-count, interval-hours. Not a fix: deleting the setting, because the default then applies | invalid-enum',
      'simplification.trigger | Invalid simplification trigger: found "x". Fix: use one of pre-review, post-merge-count, post-merge-interval. Not a fix: deleting the setting, because the default then applies | invalid-enum',
    ],
  );
  assert.deepEqual(rejectionsFor({ secrets: { credentialModes: "oauth-secret" } }), [
    "secrets.credentialModes | Expected credentialModes to be an object | invalid-object",
  ]);
  assert.deepEqual(rejectionsFor({ checks: { tools: ["not-a-tool", "ty"] } }), [
    'checks.tools[0] | Invalid tool for agent runs: found "not-a-tool". Fix: use one of shfmt, typos, ruff, shellcheck, zip, markdownlint-cli2, pyright, pytest, biome, ast-grep, golangci-lint, osv-scanner, knip, actionlint, zizmor, gitleaks, ty, hadolint, yamllint, tombi, or delete the entry if agent runs do not need it. Not a fix: switching a check on or off here, because this list only names what agent runs install | invalid-enum',
  ]);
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
  assert.equal(loadConfigStrict({ sourcePath: "x.json", env: {} }).policy.path, "x.json");
  assert.throws(
    () => loadConfigStrict({ schemaVersion: 1, env: {} }),
    /Unknown top-level key "env"/u,
  );
});

test("a removed section gets a fix that does not keep it under another name", () => {
  assert.deepEqual(rejectionsFor({ policy: { path: "x" } }), [
    'policy | Unknown top-level key "policy" (a key that starts with "x-" sets nothing). Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file | unknown-top-level-key',
  ]);
});
