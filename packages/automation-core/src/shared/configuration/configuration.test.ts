import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  CONFIGURATION_SWITCHES as KERNEL_CONFIGURATION_SWITCHES,
  SWITCH_KINDS,
} from "#shared/kernel/index.ts";
import {
  compileAutomationSchema,
  findRepoRoot,
} from "#shared/runtime/automation-schema.fixture.ts";

import {
  CONFIGURATION_SWITCHES as ROOT_CONFIGURATION_SWITCHES,
  type SwitchKind as RootSwitchKind,
} from "../../index.ts";
import {
  CONFIGURATION_SWITCH_NAMES,
  CONFIGURATION_SWITCHES,
  ConfigValidationError,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  DEFAULT_STAGE_ROUTING,
  loadConfig,
  loadConfigStrict,
  MODEL_LEVELS,
  parseAutomationConfig,
  resolveEffectiveSwitches,
  type SwitchKind,
} from "./index.ts";

const validate = compileAutomationSchema();

function assertConfigRejected(section: Readonly<Record<string, unknown>>, pattern: RegExp): void {
  assert.throws(() => loadConfigStrict({ schemaVersion: 1, ...section }), pattern);
}

test("canonical defaults use automation.json and never default any stage to fast", () => {
  assert.equal(DEFAULT_CONFIG_PATH, "automation.json");
  assert.deepEqual(MODEL_LEVELS, ["frontier", "strong", "balanced", "fast"]);
  assert.equal(DEFAULT_STAGE_ROUTING.triage?.profile?.capabilityTier, "balanced");
  assert.equal(DEFAULT_STAGE_ROUTING["work-triage"]?.profile?.capabilityTier, "balanced");
  for (const [stageId, stage] of Object.entries(DEFAULT_STAGE_ROUTING)) {
    assert.notEqual(
      stage.profile?.capabilityTier,
      "fast",
      `Stage ${stageId} must not default to fast tier`,
    );
  }
  assert.equal(loadConfig().schemaVersion, 1);
  assert.equal(loadConfig().pipeline.executionMode, "parallel");
  const repoAutomationJson = readFileSync(path.join(findRepoRoot(), "automation.json"), "utf8");
  assert.doesNotThrow(() => loadConfigStrict(repoAutomationJson));
  assert.equal(DEFAULT_AUTOMATION_CONFIG.compute.agentRunner, "ubuntu-24.04");
  assert.equal(DEFAULT_AUTOMATION_CONFIG.compute.controlRunner, "ubuntu-slim");
  assert.equal(DEFAULT_AUTOMATION_CONFIG.compute.tokenBrokerRunner, "ubuntu-slim");
  assert.equal(DEFAULT_AUTOMATION_CONFIG.workTracking.statusField, "Work status");
  assert.equal(DEFAULT_AUTOMATION_CONFIG.telemetry.sink, "jsonl-artifact");
  assert.deepEqual(DEFAULT_AUTOMATION_CONFIG.workAdmission.bypassTags, []);
  assert.deepEqual(DEFAULT_AUTOMATION_CONFIG.capabilities, {});
  assert.deepEqual(DEFAULT_AUTOMATION_CONFIG.stages["merge-risk"], {
    enabled: true,
    mode: "tiered",
    escalateOn: ["security-path", "billing"],
  });

  const minimal = loadConfigStrict({ schemaVersion: 1 });
  assert.equal(minimal.workTracking.statusField, "Work status");
  assert.equal(minimal.telemetry.sink, "jsonl-artifact");
  assert.deepEqual(minimal.workAdmission.bypassTags, []);
  assert.deepEqual(minimal.stages["merge-risk"], DEFAULT_AUTOMATION_CONFIG.stages["merge-risk"]);
  assert.equal(minimal.stages["merge-risk"]?.semanticClassifier, undefined);

  const overridden = loadConfigStrict({
    schemaVersion: 1,
    workTracking: { statusField: "Status" },
    telemetry: { sink: "step-summary" },
    workAdmission: { bypassTags: ["hotfix"] },
    stages: {
      "merge-risk": {
        enabled: false,
        semanticClassifier: { enabled: false },
      },
    },
  });
  assert.equal(overridden.workTracking.statusField, "Status");
  assert.equal(overridden.telemetry.sink, "step-summary");
  assert.deepEqual(overridden.workAdmission.bypassTags, ["hotfix"]);
  assert.equal(overridden.stages["merge-risk"]?.enabled, false);
  assert.equal(overridden.stages["merge-risk"]?.semanticClassifier?.enabled, false);
  assert.equal(overridden.stages["merge-risk"]?.semanticClassifier?.mode, "off");
});

test("switches share one canonical 10-switch catalog without SwitchKind shadowing or legacy aliases", () => {
  assert.equal(CONFIGURATION_SWITCHES, KERNEL_CONFIGURATION_SWITCHES);
  assert.equal(ROOT_CONFIGURATION_SWITCHES, KERNEL_CONFIGURATION_SWITCHES);
  assert.deepEqual(CONFIGURATION_SWITCH_NAMES, [
    "AUTOMATION_LANES_ENABLED",
    "AUTOMATION_LANES_REPO_ENABLED",
    "DEPENDABOT_REVIEW_ENABLED",
    "QUEUE_REUSE_ENABLED",
    "METERED_API_KEYS_ENABLED",
    "PR_REVIEW_DISABLED",
    "SECURITY_REVIEW_DISABLED",
    "ANTHROPIC_PROVIDER_DISABLED",
    "OPENAI_PROVIDER_DISABLED",
    "GOOGLE_PROVIDER_DISABLED",
  ]);
  const configKinds: readonly SwitchKind[] = SWITCH_KINDS;
  const rootKinds: readonly RootSwitchKind[] = SWITCH_KINDS;
  assert.equal(configKinds, rootKinds);
  for (const def of CONFIGURATION_SWITCHES) {
    assert.equal("legacyAliases" in def, false);
    assert.equal("invertedLegacyAliases" in def, false);
    assert.ok(SWITCH_KINDS.includes(def.kind));
    assert.equal(def.unsetState, def.polarity === "enabled" ? "disabled" : "enabled");
    assert.equal(def.failClosed, def.polarity === "enabled");
  }
});

test("switches honor canonical exact true matching and fail-closed defaults", () => {
  const defaultSwitches = resolveEffectiveSwitches({});
  assert.equal(defaultSwitches.automationLanesEnabled, false);
  assert.equal(defaultSwitches.automationLanesRepoEnabled, false);
  assert.equal(defaultSwitches.dependabotReviewEnabled, false);
  assert.equal(defaultSwitches.queueReuseEnabled, false);
  assert.equal(defaultSwitches.meteredApiKeysEnabled, false);
  assert.equal(defaultSwitches.prReviewDisabled, false);
  assert.equal(defaultSwitches.securityReviewDisabled, false);
  assert.equal(defaultSwitches.anthropicProviderDisabled, false);
  assert.equal(defaultSwitches.openaiProviderDisabled, false);
  assert.equal(defaultSwitches.googleProviderDisabled, false);
  for (const name of CONFIGURATION_SWITCH_NAMES) {
    assert.equal(defaultSwitches.resolvedFrom[name], "default");
  }

  const canonicalEnabled = resolveEffectiveSwitches({
    AUTOMATION_LANES_ENABLED: "true",
    AUTOMATION_LANES_REPO_ENABLED: "true",
    DEPENDABOT_REVIEW_ENABLED: "true",
    QUEUE_REUSE_ENABLED: "true",
    METERED_API_KEYS_ENABLED: "true",
    PR_REVIEW_DISABLED: "true",
    SECURITY_REVIEW_DISABLED: "true",
    ANTHROPIC_PROVIDER_DISABLED: "true",
    OPENAI_PROVIDER_DISABLED: "true",
    GOOGLE_PROVIDER_DISABLED: "true",
  });
  assert.equal(canonicalEnabled.automationLanesEnabled, true);
  assert.equal(canonicalEnabled.automationLanesRepoEnabled, true);
  assert.equal(canonicalEnabled.dependabotReviewEnabled, true);
  assert.equal(canonicalEnabled.queueReuseEnabled, true);
  assert.equal(canonicalEnabled.meteredApiKeysEnabled, true);
  assert.equal(canonicalEnabled.prReviewDisabled, true);
  assert.equal(canonicalEnabled.securityReviewDisabled, true);
  assert.equal(canonicalEnabled.anthropicProviderDisabled, true);
  assert.equal(canonicalEnabled.openaiProviderDisabled, true);
  assert.equal(canonicalEnabled.googleProviderDisabled, true);
  for (const name of CONFIGURATION_SWITCH_NAMES) {
    assert.equal(canonicalEnabled.resolvedFrom[name], "canonical");
  }

  const nonTrueIgnored = resolveEffectiveSwitches({
    AUTOMATION_LANES_ENABLED: "1",
    DEPENDABOT_REVIEW_ENABLED: "yes",
    QUEUE_REUSE_ENABLED: "false",
    METERED_API_KEYS_ENABLED: "false",
  });
  assert.equal(nonTrueIgnored.automationLanesEnabled, false);
  assert.equal(nonTrueIgnored.dependabotReviewEnabled, false);
  assert.equal(nonTrueIgnored.queueReuseEnabled, false);
  assert.equal(nonTrueIgnored.meteredApiKeysEnabled, false);
  assert.equal(nonTrueIgnored.resolvedFrom.DEPENDABOT_REVIEW_ENABLED, "canonical");
  assert.equal(nonTrueIgnored.resolvedFrom.QUEUE_REUSE_ENABLED, "canonical");
  assert.equal(nonTrueIgnored.resolvedFrom.METERED_API_KEYS_ENABLED, "canonical");
});

test("loader parses canonical automation.json matching kernel ResolvedAutomationConfig", () => {
  const config = loadConfig({
    raw: {
      schemaVersion: 1,
      secrets: {
        provider: "oidc-token-broker",
        credentialModes: { anthropic: "oauth-secret" },
        envMapping: { anthropic: "OIDC_TOKEN" },
      },
      workTracking: { provider: "github-issues", statusField: "Stage" },
      compute: { agentRunner: "self-hosted-linux" },
      execution: {
        defaultHarness: "claude-code",
        mcpServers: [{ name: "docs", transport: "stdio", command: "mcp-docs" }],
      },
      checks: {
        customChecks: [{ id: "smoke", command: "npm run smoke" }],
        statefulVerification: {
          command: "npm run verify:tui",
          mode: "tui",
          seedFlag: "--seed",
        },
      },
      stages: {
        specVerify: {
          mode: "enforcing",
          skipPaths: ["README.md"],
        },
      },
      "x-customVendor": { enabled: true },
    },
  });

  assert.equal(config.secrets.provider, "oidc-token-broker");
  assert.equal(config.workTracking.statusField, "Stage");
  assert.equal(config.compute.agentRunner, "self-hosted-linux");
  assert.equal(config.execution.defaultHarness, "claude-code");
  assert.equal(config.execution.mcpServers[0]?.name, "docs");
  assert.equal(config.checks.statefulVerification?.mode, "tui");
  assert.equal(config.checks.customChecks[0]?.id, "smoke");
  assert.equal(config.extensions["x-customVendor"] !== undefined, true);
  assert.equal(config.stages["spec-verify"]?.mode, "enforcing");
});

test("loader enforces canonical automation.json and rejects unknown top-level sections", () => {
  const canonical = parseAutomationConfig({
    sourcePath: "automation.json",
    raw: {
      schemaVersion: 1,
      checks: {
        languages: ["go"],
      },
    },
  });
  if (!canonical.ok) {
    assert.fail("Expected canonical automation.json config to parse");
  }
  assert.equal(canonical.sourceFormat, "automation");
  assert.deepEqual(canonical.config.checks.languages, ["go"]);
  assert.equal(canonical.warnings.length, 0);

  assert.throws(
    () =>
      loadConfigStrict({
        unknownLegacySection: { enabled: true },
      }),
    ConfigValidationError,
  );
});

test("each level keeps its own name", () => {
  for (const modelLevel of MODEL_LEVELS) {
    const config = loadConfigStrict({
      schemaVersion: 1,
      execution: {
        stages: { "pull-request-unblocking": { profile: { capabilityTier: modelLevel } } },
      },
    });
    assert.equal(
      config.execution.stages["pull-request-unblocking"]?.profile?.capabilityTier,
      modelLevel,
    );
  }
});

test("execution.stages overrides survive default merging and retain provider, command, and prompt", () => {
  const withoutTopLevel = parseAutomationConfig(
    JSON.stringify({
      schemaVersion: 1,
      execution: {
        stages: {
          "code-review": {
            enabled: false,
            harness: "claude-code",
            provider: "anthropic",
            command: ["custom-agent", "--json"],
            prompt: "prompts/custom-review.md",
            maxTurns: 7,
          },
        },
      },
    }),
  );
  assert.equal(withoutTopLevel.ok, true);
  const stage = withoutTopLevel.config.execution.stages["code-review"];
  assert.equal(stage?.enabled, false);
  assert.equal(stage?.harness, "claude-code");
  assert.equal(stage?.provider, "anthropic");
  assert.deepEqual(stage?.command, ["custom-agent", "--json"]);
  assert.equal(stage?.prompt, "prompts/custom-review.md");
  assert.equal(stage?.maxTurns, 7);
  assert.equal(withoutTopLevel.config.stages["code-review"]?.enabled, false);

  const withTopLevelOverride = parseAutomationConfig(
    JSON.stringify({
      schemaVersion: 1,
      execution: {
        stages: {
          "code-review": {
            harness: "claude-code",
            provider: "anthropic",
            command: ["custom-agent", "--json"],
            prompt: "prompts/custom-review.md",
            maxTurns: 7,
          },
        },
      },
      stages: {
        "code-review": {
          mode: "advisory",
        },
      },
    }),
  );
  assert.equal(withTopLevelOverride.ok, true);
  const merged = withTopLevelOverride.config.execution.stages["code-review"];
  assert.equal(merged?.harness, "claude-code");
  assert.equal(merged?.provider, "anthropic");
  assert.deepEqual(merged?.command, ["custom-agent", "--json"]);
  assert.equal(merged?.prompt, "prompts/custom-review.md");
  assert.equal(merged?.maxTurns, 7);
  assert.equal(merged?.mode, "advisory");
});

test("checks.mutation, checks.mutationTesting, stages.mutationTesting, and stages.scanArchitecture resolve additively", () => {
  assert.equal(DEFAULT_STAGE_ROUTING["architecture-scanning"]?.profile?.capabilityTier, "strong");
  assert.equal(DEFAULT_STAGE_ROUTING["mutation-testing"]?.profile?.capabilityTier, "balanced");

  const parsed = loadConfigStrict({
    schemaVersion: 1,
    checks: {
      mutation: {
        setupCommand: "npm ci --offline",
        coveringTestCommand: "npm test",
      },
      mutationTesting: {
        excludePaths: ["**/*.test.ts", "dist/**"],
        partitionRules: [
          {
            name: "core",
            paths: ["packages/core/src/**"],
            coveringTestCommand: "npm --prefix packages/core test",
            maxMutants: 12,
          },
        ],
        maxMutants: 24,
        maxMutantsPerPartition: 8,
        timeoutMs: 120000,
      },
    },
    stages: {
      mutationTesting: {
        coveringTestCommand: "npm run test:unit",
        mutateGlobs: ["src/**/*.ts"],
      },
      scanArchitecture: {
        maxOpenIssues: 4,
        maxProposalsPerRun: 3,
        cadenceDays: 14,
        labels: ["architecture", "proposal"],
        telemetrySummaryEnabled: true,
        telemetrySummaryPath: ".automation-context/telemetry-summary.v1.json",
      },
    },
  });

  assert.equal(parsed.checks.mutation?.setupCommand, "npm ci --offline");
  assert.equal(parsed.checks.mutationTesting?.coveringTestCommand, "npm test");
  assert.deepEqual(parsed.checks.mutationTesting?.excludePaths, ["**/*.test.ts", "dist/**"]);
  assert.equal(parsed.checks.mutationTesting?.partitionRules?.length, 1);
  assert.equal(parsed.stages["mutation-testing"]?.coveringTestCommand, "npm run test:unit");
  assert.deepEqual(parsed.stages["mutation-testing"]?.mutateGlobs, ["src/**/*.ts"]);
  assert.equal(parsed.stages["architecture-scanning"]?.maxOpenIssues, 4);
  assert.equal(parsed.stages["architecture-scanning"]?.maxProposalsPerRun, 3);
  assert.equal(parsed.stages["architecture-scanning"]?.cadenceDays, 14);
  assert.equal(parsed.stages["architecture-scanning"]?.telemetrySummaryEnabled, true);
  assert.equal(parsed.execution.stages["architecture-scanning"]?.profile?.capabilityTier, "strong");
});

test("execution.stages normalizes scanArchitecture, mutationTesting, and specVerify aliases into canonical stage policies", () => {
  const disabled = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: {
        scanArchitecture: { mode: "off" },
        mutationTesting: { enabled: false },
        specVerify: { mode: "off" },
      },
    },
  });

  assert.equal(disabled.stages["architecture-scanning"]?.mode, "off");
  assert.equal(disabled.stages["architecture-scanning"]?.enabled, false);
  assert.equal(disabled.execution.stages["architecture-scanning"]?.mode, "off");
  assert.equal(disabled.execution.stages["architecture-scanning"]?.enabled, false);
  assert.equal(Object.hasOwn(disabled.stages, "scanArchitecture"), false);
  assert.equal(Object.hasOwn(disabled.execution.stages, "scanArchitecture"), false);

  assert.equal(disabled.stages["mutation-testing"]?.enabled, false);
  assert.equal(disabled.execution.stages["mutation-testing"]?.enabled, false);
  assert.equal(Object.hasOwn(disabled.stages, "mutationTesting"), false);
  assert.equal(Object.hasOwn(disabled.execution.stages, "mutationTesting"), false);

  assert.equal(disabled.stages["spec-verify"]?.mode, "off");
  assert.equal(disabled.stages["spec-verify"]?.enabled, false);
  assert.equal(disabled.execution.stages["spec-verify"]?.enabled, false);
  assert.equal(Object.hasOwn(disabled.stages, "specVerify"), false);
  assert.equal(Object.hasOwn(disabled.execution.stages, "specVerify"), false);

  const aliasMatrix = [
    ["scanArchitecture", "architecture-scanning"],
    ["architecture-scanning", "architecture-scanning"],
    ["mutationTesting", "mutation-testing"],
    ["mutation-testing", "mutation-testing"],
    ["specVerify", "spec-verify"],
    ["spec-verify", "spec-verify"],
  ] as const;

  for (const [aliasKey, canonicalKey] of aliasMatrix) {
    for (const disablePatch of [{ enabled: false }, { mode: "off" as const }]) {
      for (const section of [
        { execution: { stages: { [aliasKey]: disablePatch } } },
        { execution: { stageOverrides: { [aliasKey]: disablePatch } } },
        { stages: { [aliasKey]: disablePatch } },
      ]) {
        const resolved = loadConfigStrict({
          schemaVersion: 1,
          ...section,
        });
        assert.equal(
          resolved.stages[canonicalKey]?.enabled,
          false,
          `${aliasKey} with ${JSON.stringify(disablePatch)} should disable stages[${canonicalKey}]`,
        );
        assert.equal(
          resolved.execution.stages[canonicalKey]?.enabled,
          false,
          `${aliasKey} with ${JSON.stringify(disablePatch)} should disable execution.stages[${canonicalKey}]`,
        );
        if (aliasKey !== canonicalKey) {
          assert.equal(Object.hasOwn(resolved.stages, aliasKey), false);
          assert.equal(Object.hasOwn(resolved.execution.stages, aliasKey), false);
        }
        if ("mode" in disablePatch) {
          assert.equal(resolved.stages[canonicalKey]?.mode, "off");
          assert.equal(resolved.execution.stages[canonicalKey]?.mode, "off");
        }
      }
    }
  }

  const reEnabled = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: {
        specVerify: { mode: "off" },
      },
    },
    stages: {
      "spec-verify": { enabled: true },
    },
  });
  assert.equal(reEnabled.stages["spec-verify"]?.enabled, true);
  assert.equal(reEnabled.execution.stages["spec-verify"]?.enabled, true);
  assert.equal(reEnabled.stages["spec-verify"]?.mode, undefined);

  const overridden = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: {
        scanArchitecture: { enabled: false },
      },
    },
    stages: {
      scanArchitecture: { enabled: true },
    },
  });

  assert.equal(overridden.stages["architecture-scanning"]?.enabled, true);
  assert.equal(overridden.execution.stages["architecture-scanning"]?.enabled, true);
});

test("execution.stageOverrides parses per schema and execution.stages wins over it", () => {
  const overridden = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stageOverrides: {
        "work-implementation": {
          profile: { capabilityTier: "frontier" },
          maxTurns: 60,
        },
        specVerify: { mode: "off" },
      },
    },
  });

  assert.equal(overridden.execution.stages["work-implementation"]?.maxTurns, 60);
  assert.equal(overridden.stages["spec-verify"]?.mode, "off");

  const merged = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stageOverrides: { "code-review": { maxTurns: 30 } },
      stages: { "code-review": { maxTurns: 25 } },
    },
  });
  assert.equal(merged.execution.stages["code-review"]?.maxTurns, 25);
});

test("checks.staticAnalysis parses per-tool toggles and modes and rejects unknown tools", () => {
  const configured = loadConfigStrict({
    schemaVersion: 1,
    checks: {
      languages: ["python", "dockerfile", "yaml", "toml"],
      tools: ["ty", "hadolint", "yamllint", "tombi"],
      staticAnalysis: {
        mode: "advisory",
        tools: {
          ty: { enabled: true, mode: "enforcing" },
          hadolint: { enabled: false },
          yamllint: { mode: "auto" },
          tombi: { enabled: true, mode: "advisory" },
          biome: { includePlugins: false },
        },
      },
    },
  });
  assert.equal(configured.checks.staticAnalysis?.mode, "advisory");
  assert.equal(configured.checks.staticAnalysis?.tools?.ty?.mode, "enforcing");
  assert.equal(configured.checks.staticAnalysis?.tools?.hadolint?.enabled, false);
  assert.equal(configured.checks.staticAnalysis?.tools?.biome?.includePlugins, false);

  assertConfigRejected(
    {
      checks: {
        staticAnalysis: {
          tools: { "not-a-tool": { enabled: false } },
        },
      },
    },
    /checks\.staticAnalysis\.tools\.not-a-tool: Unknown static analysis tool "not-a-tool"\. Fix: .* or delete it\. Not a fix: /u,
  );
});

test("checks.runChecks parses check toggles, globs, modes, and rejects invalid keys or modes", () => {
  const configured = loadConfigStrict({
    schemaVersion: 1,
    checks: {
      runChecks: {
        markdownGlobs: ["**/*.md", "dot_claude/CLAUDE.md.tmpl"],
        shellGlobs: ["dot_bashrc"],
        commentLint: false,
        policyRatchets: true,
        policyRatchetsMode: "enforcing",
        workflowPolicies: "enforcing",
        shfmt: true,
        typosExclude: "vendor/**",
        typosPaths: ". .changes",
        editorconfigExclude: "^vendor/",
        ty: false,
        hadolint: true,
        hadolintMode: "advisory",
        yamllint: true,
        tombi: false,
      },
    },
  });
  assert.deepEqual(configured.checks.runChecks?.markdownGlobs, [
    "**/*.md",
    "dot_claude/CLAUDE.md.tmpl",
  ]);
  assert.deepEqual(configured.checks.runChecks?.shellGlobs, ["dot_bashrc"]);
  assert.equal(configured.checks.runChecks?.commentLint, false);
  assert.equal(configured.checks.runChecks?.shfmt, true);
  assert.equal(configured.checks.runChecks?.typosExclude, "vendor/**");
  assert.equal(configured.checks.runChecks?.typosPaths, ". .changes");
  assert.equal(configured.checks.runChecks?.editorconfigExclude, "^vendor/");
  assert.equal(configured.checks.runChecks?.ty, false);
  assert.equal(configured.checks.runChecks?.hadolintMode, "advisory");
  assert.equal(configured.checks.runChecks?.tombi, false);

  assertConfigRejected(
    {
      checks: {
        runChecks: {
          tyMode: "invalid-mode",
        },
      },
    },
    /checks\.runChecks\.tyMode/u,
  );

  assertConfigRejected(
    {
      checks: {
        runChecks: {
          maxFileLines: false,
        },
      },
    },
    /checks\.runChecks\.maxFileLines/u,
  );

  assertConfigRejected(
    {
      checks: {
        runChecks: {
          unknownKnob: true,
        },
      },
    },
    /checks\.runChecks\.unknownKnob/u,
  );
});

test("incremental stage configuration parses on both stages and execution.stages and validates against automation.schema.json", () => {
  const validDoc = {
    schemaVersion: 1,
    stages: {
      "code-review": {
        enabled: true,
        incremental: {
          enabled: true,
          partitionCache: true,
          followUpMode: "delta-focused",
          convergeAfterRound: 2,
        },
      },
      "security-review": {
        enabled: true,
        incremental: {
          enabled: true,
          carryForwardSecurityOnNonSensitiveDelta: true,
          allowTestOnlyDelta: true,
        },
      },
    },
    execution: {
      stages: {
        "code-review": {
          enabled: true,
          incremental: {
            enabled: true,
            followUpMode: "blocking-only",
            convergeAfterRound: 3,
          },
        },
      },
    },
  };
  assert.equal(validate(validDoc), true, JSON.stringify(validate.errors));

  const parsed = loadConfigStrict(validDoc);
  assert.deepEqual(parsed.stages["code-review"]?.incremental, {
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  });
  assert.deepEqual(parsed.stages["security-review"]?.incremental, {
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: true,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  });
  assert.equal(parsed.execution.stages["code-review"]?.incremental?.followUpMode, "delta-focused");

  const execOnly = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: {
        "code-review": {
          incremental: {
            enabled: true,
            followUpMode: "blocking-only",
            convergeAfterRound: 3,
          },
        },
      },
    },
  });
  assert.equal(
    execOnly.execution.stages["code-review"]?.incremental?.followUpMode,
    "blocking-only",
  );
  assert.equal(execOnly.execution.stages["code-review"]?.incremental?.convergeAfterRound, 3);
  assert.equal(execOnly.stages["code-review"]?.incremental?.followUpMode, "blocking-only");

  assert.equal(
    validate({
      schemaVersion: 1,
      stages: {
        "code-review": {
          incremental: { enabled: true, bogusField: true },
        },
      },
    }),
    false,
  );
  assertConfigRejected(
    {
      stages: {
        "code-review": {
          incremental: { enabled: true, followUpMode: "invalid" },
        },
      },
    },
    /stages\.code-review\.incremental\.followUpMode/u,
  );
  assertConfigRejected(
    {
      stages: {
        "code-review": {
          incremental: { enabled: true, unknownField: 1 },
        },
      },
    },
    /stages\.code-review\.incremental\.unknownField/u,
  );

  const defaulted = loadConfigStrict({ schemaVersion: 1 });
  assert.deepEqual(defaulted.stages["code-review"]?.incremental, {
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  });
  assert.deepEqual(
    defaulted.execution.stages["security-review"]?.incremental,
    defaulted.stages["code-review"]?.incremental,
  );

  const optedOutStages = loadConfigStrict({
    schemaVersion: 1,
    stages: {
      "code-review": { incremental: { enabled: false } },
      "security-review": { incremental: { enabled: false } },
    },
  });
  assert.equal(optedOutStages.stages["code-review"]?.incremental?.enabled, false);
  assert.equal(optedOutStages.execution.stages["code-review"]?.incremental?.enabled, false);
  assert.equal(optedOutStages.stages["security-review"]?.incremental?.enabled, false);
  assert.equal(optedOutStages.execution.stages["security-review"]?.incremental?.enabled, false);

  const optedOutExecution = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: {
        "code-review": { incremental: { enabled: false } },
      },
    },
  });
  assert.equal(optedOutExecution.execution.stages["code-review"]?.incremental?.enabled, false);
  assert.equal(optedOutExecution.stages["code-review"]?.incremental?.enabled, false);
});

test("checks.codeql and checks.prContract parse, validate against schema, and reject invalid fields", () => {
  const validDoc = {
    schemaVersion: 1,
    checks: {
      codeql: {
        languages: ["actions", "go", "javascript-typescript"],
        minRateLimitRemaining: 500,
        maxAgeDays: 3.5,
      },
      prContract: {
        draft: "refuse",
        exemptAuthors: ["dependabot[bot]", "melodic-standards-sync[bot]"],
        enforceHoldLabel: true,
        allowForks: true,
        holdLabel: "needs-human",
        types: ["feat", "fix", "chore"],
        requireScope: false,
        doNotMergeLabel: "do-not-merge",
        linkageMode: "enforce",
        issueRefPattern: "#[0-9]+",
        rateLimitWaitSeconds: 120,
      },
    },
  };
  assert.equal(validate(validDoc), true, JSON.stringify(validate.errors));

  const parsed = loadConfigStrict(validDoc);
  assert.deepEqual(parsed.checks.codeql, validDoc.checks.codeql);
  assert.deepEqual(parsed.checks.prContract, validDoc.checks.prContract);
  assert.equal(loadConfig().checks.codeql, undefined);
  assert.equal(loadConfig().checks.prContract, undefined);

  assert.equal(
    validate({
      schemaVersion: 1,
      checks: { codeql: { languages: ["rust"] } },
    }),
    false,
  );
  assert.equal(
    validate({
      schemaVersion: 1,
      checks: { codeql: { languages: [] } },
    }),
    false,
  );
  assert.equal(
    validate({
      schemaVersion: 1,
      checks: { prContract: { rateLimitWaitSeconds: 3601 } },
    }),
    false,
  );
  assertConfigRejected(
    {
      checks: { codeql: { languages: ["actions", "actions"] } },
    },
    /checks\.codeql\.languages\[1\]/u,
  );
  assertConfigRejected(
    {
      checks: { codeql: { maxAgeDays: 0 } },
    },
    /checks\.codeql\.maxAgeDays/u,
  );
  assertConfigRejected(
    {
      checks: { prContract: { draft: "maybe" } },
    },
    /checks\.prContract\.draft/u,
  );
  assertConfigRejected(
    {
      checks: { prContract: { unknownKey: true } },
    },
    /checks\.prContract\.unknownKey/u,
  );
});
