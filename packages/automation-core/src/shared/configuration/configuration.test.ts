import assert from "node:assert/strict";
import test from "node:test";

import {
  applyVerifierRoutingPolicy,
  CAPABILITY_TIERS,
  ConfigValidationError,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  DEFAULT_STAGE_ROUTING,
  loadConfig,
  loadConfigStrict,
  parseAutomationConfig,
  resolveCatalogModel,
  resolveEffectiveSwitches,
  resolveStageGrants,
  validateStageEscalation,
  validateStageModel,
} from "./index.ts";

test("canonical defaults use automation.json and never default any stage to fast", () => {
  assert.equal(DEFAULT_CONFIG_PATH, "automation.json");
  assert.deepEqual(CAPABILITY_TIERS, ["frontier", "balanced", "fast"]);
  assert.equal(
    DEFAULT_STAGE_ROUTING.triage?.profile?.capabilityTier,
    "balanced",
  );
  assert.equal(
    DEFAULT_STAGE_ROUTING["work-triage"]?.profile?.capabilityTier,
    "balanced",
  );
  for (const [stageId, stage] of Object.entries(DEFAULT_STAGE_ROUTING)) {
    assert.notEqual(
      stage.profile?.capabilityTier,
      "fast",
      `Stage ${stageId} must not default to fast tier`,
    );
  }
  assert.equal(loadConfig().schemaVersion, 1);
  assert.equal(loadConfig().pipeline.executionMode, "parallel");
});

test("switches honor exact true matching and inverted CLAUDE_API_KEYS_DISABLED alias", () => {
  const defaultSwitches = resolveEffectiveSwitches({});
  assert.equal(defaultSwitches.automationLanesEnabled, false);
  assert.equal(defaultSwitches.meteredApiKeysEnabled, false);

  const enabledViaLegacy = resolveEffectiveSwitches({
    CLAUDE_API_KEYS_DISABLED: "false",
    FACTORY_LANES_REPO_ENABLED: "true",
  });
  assert.equal(enabledViaLegacy.meteredApiKeysEnabled, true);
  assert.equal(
    enabledViaLegacy.resolvedFrom.METERED_API_KEYS_ENABLED,
    "inverted-legacy",
  );
  assert.equal(enabledViaLegacy.automationLanesRepoEnabled, true);

  const canonicalOverridesLegacy = resolveEffectiveSwitches({
    METERED_API_KEYS_ENABLED: "false",
    CLAUDE_API_KEYS_DISABLED: "false",
  });
  assert.equal(canonicalOverridesLegacy.meteredApiKeysEnabled, false);
  assert.equal(
    canonicalOverridesLegacy.resolvedFrom.METERED_API_KEYS_ENABLED,
    "canonical",
  );
});

test("loader parses canonical automation.json matching kernel ResolvedAutomationConfig", () => {
  const config = loadConfig({
    raw: {
      secrets: {
        provider: "oidc-token-broker",
        credentialModes: { anthropic: "oauth-secret" },
        envMapping: { anthropic: "OIDC_TOKEN" },
      },
      workTracking: { provider: "github-issues", statusField: "Stage" },
      compute: { agentRunner: "self-hosted-linux" },
      execution: {
        defaultHarness: "codex-cli",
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
  assert.equal(config.execution.defaultHarness, "codex-cli");
  assert.equal(config.execution.mcpServers[0]?.name, "docs");
  assert.equal(config.checks.statefulVerification?.mode, "tui");
  assert.equal(config.checks.customChecks[0]?.id, "smoke");
  assert.equal(config.extensions["x-customVendor"] !== undefined, true);
  assert.equal(config.stages["spec-verify"]?.mode, "enforcing");
});

test("loader tolerates legacy .factory.json with deprecated mutationMinKillRatePct while strict mode rejects it", () => {
  const legacyResult = parseAutomationConfig({
    sourcePath: ".factory.json",
    raw: {
      checks: {
        ratchets: {
          mutationMinKillRatePct: 60,
          bidiUnicode: true,
        },
      },
    },
  });
  if (!legacyResult.ok) {
    assert.fail("Expected legacy .factory.json config to parse");
  }
  assert.equal(legacyResult.sourceFormat, "factory");
  assert.equal(legacyResult.config.checks.ratchets.bidiUnicode, "error");
  assert.equal(legacyResult.warnings.length, 1);
  assert.equal(legacyResult.warnings[0]?.code, "deprecated-mutation-gate");

  assert.throws(
    () =>
      loadConfigStrict({
        checks: { ratchets: { mutationMinKillRatePct: 60 } },
      }),
    ConfigValidationError,
  );
});

test("routing validation separates stage model and escalation checks cleanly", () => {
  const switches = resolveEffectiveSwitches({
    OPENAI_PROVIDER_DISABLED: "true",
  });
  const rejections: { path: string; message: string; code: string }[] = [];

  validateStageModel(
    "code-review",
    {
      enabled: true,
      profile: { capabilityTier: "balanced" },
      effort: "medium",
      model: "gpt-5",
    },
    switches,
    rejections,
  );
  assert.equal(rejections.length, 1);
  assert.equal(rejections[0]?.code, "disabled-provider-model");

  validateStageEscalation(
    "code-review",
    {
      enabled: true,
      escalateOn: [],
    },
    rejections,
  );
  assert.equal(rejections.length, 2);
});

test("applyVerifierRoutingPolicy returns promotions and violations purely without callbacks", () => {
  const result = applyVerifierRoutingPolicy(
    {
      ...DEFAULT_AUTOMATION_CONFIG.execution.stages,
      "code-review": {
        enabled: true,
        profile: { capabilityTier: "fast" },
        effort: "medium",
        model: "claude-sonnet-5-5",
      },
    },
    {
      minimumTier: "balanced",
      requireDistinctVerifierProvider: true,
      implementerModelId: "claude-opus-5-5",
    },
  );

  assert.equal(
    result.stages["code-review"]?.profile?.capabilityTier,
    "balanced",
  );
  assert.equal(result.promotions.length, 1);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]?.code, "same-provider-verifier");

  const grants = resolveStageGrants(
    "work-implementation",
    DEFAULT_AUTOMATION_CONFIG,
    resolveEffectiveSwitches({ METERED_API_KEYS_ENABLED: "true" }),
  );
  assert.equal(grants.meteredApiKeysEnabled, true);
  assert.ok(grants.allowedEffects.includes("pull-request-write"));
  assert.equal(
    resolveCatalogModel({ tier: "balanced", provider: "anthropic" })?.id,
    "claude-sonnet-5-5",
  );
});

test("execution.stages overrides survive default merging and retain provider, command, and prompt", () => {
  const withoutTopLevel = parseAutomationConfig(
    JSON.stringify({
      schemaVersion: 1,
      execution: {
        stages: {
          "code-review": {
            enabled: false,
            harness: "codex-cli",
            provider: "custom-command",
            command: ["custom-agent", "--json"],
            prompt: "prompts/custom-review.md",
            maxTurns: 7,
          },
        },
      },
    }),
  );
  assert.equal(withoutTopLevel.ok, true);
  if (!withoutTopLevel.ok) {
    return;
  }
  const stage = withoutTopLevel.config.execution.stages["code-review"];
  assert.equal(stage?.enabled, false);
  assert.equal(stage?.harness, "codex-cli");
  assert.equal(stage?.provider, "custom-command");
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
            harness: "codex-cli",
            provider: "custom-command",
            command: ["custom-agent", "--json"],
            prompt: "prompts/custom-review.md",
            maxTurns: 7,
          },
        },
      },
      stages: {
        "code-review": {
          maxTurns: 11,
        },
      },
    }),
  );
  assert.equal(withTopLevelOverride.ok, true);
  if (!withTopLevelOverride.ok) {
    return;
  }
  const merged = withTopLevelOverride.config.execution.stages["code-review"];
  assert.equal(merged?.harness, "codex-cli");
  assert.equal(merged?.provider, "custom-command");
  assert.deepEqual(merged?.command, ["custom-agent", "--json"]);
  assert.equal(merged?.prompt, "prompts/custom-review.md");
  assert.equal(merged?.maxTurns, 11);
});

test("checks.mutation, checks.mutationTesting, stages.mutationTesting, and stages.scanArchitecture resolve additively", () => {
  assert.equal(
    DEFAULT_STAGE_ROUTING["architecture-scanning"]?.profile?.capabilityTier,
    "frontier",
  );
  assert.equal(
    DEFAULT_STAGE_ROUTING["mutation-testing"]?.profile?.capabilityTier,
    "balanced",
  );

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
  assert.deepEqual(parsed.checks.mutationTesting?.excludePaths, [
    "**/*.test.ts",
    "dist/**",
  ]);
  assert.equal(parsed.checks.mutationTesting?.partitionRules?.length, 1);
  assert.equal(
    parsed.stages["mutation-testing"]?.coveringTestCommand,
    "npm run test:unit",
  );
  assert.deepEqual(parsed.stages["mutation-testing"]?.mutateGlobs, [
    "src/**/*.ts",
  ]);
  assert.equal(parsed.stages["architecture-scanning"]?.maxOpenIssues, 4);
  assert.equal(parsed.stages["architecture-scanning"]?.maxProposalsPerRun, 3);
  assert.equal(parsed.stages["architecture-scanning"]?.cadenceDays, 14);
  assert.equal(
    parsed.stages["architecture-scanning"]?.telemetrySummaryEnabled,
    true,
  );
  assert.equal(
    parsed.execution.stages["architecture-scanning"]?.profile?.capabilityTier,
    "frontier",
  );
});

test("execution.stages normalizes scanArchitecture, mutationTesting, and specVerify aliases into canonical stage policies", () => {
  const disabled = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      stages: {
        scanArchitecture: { mode: "off", maxOpenIssues: 2 },
        mutationTesting: { enabled: false },
        specVerify: { mode: "off" },
      },
    },
  });

  assert.equal(disabled.stages["architecture-scanning"]?.mode, "off");
  assert.equal(disabled.stages["architecture-scanning"]?.enabled, false);
  assert.equal(disabled.stages["architecture-scanning"]?.maxOpenIssues, 2);
  assert.equal(disabled.execution.stages["architecture-scanning"]?.mode, "off");
  assert.equal(
    disabled.execution.stages["architecture-scanning"]?.enabled,
    false,
  );
  assert.equal(Object.hasOwn(disabled.stages, "scanArchitecture"), false);
  assert.equal(
    Object.hasOwn(disabled.execution.stages, "scanArchitecture"),
    false,
  );

  assert.equal(disabled.stages["mutation-testing"]?.enabled, false);
  assert.equal(disabled.execution.stages["mutation-testing"]?.enabled, false);
  assert.equal(Object.hasOwn(disabled.stages, "mutationTesting"), false);
  assert.equal(
    Object.hasOwn(disabled.execution.stages, "mutationTesting"),
    false,
  );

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
          assert.equal(
            Object.hasOwn(resolved.execution.stages, aliasKey),
            false,
          );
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
  assert.equal(
    overridden.execution.stages["architecture-scanning"]?.enabled,
    true,
  );
});

test("execution.policy.blockedCapabilityTiers and execution.stageOverrides parse per schema while keeping flat fallback", () => {
  const fromPolicy = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      policy: {
        blockedCapabilityTiers: ["fast"],
      },
      stageOverrides: {
        "work-implementation": {
          profile: { capabilityTier: "frontier" },
          maxTurns: 60,
        },
        specVerify: { mode: "off" },
      },
    },
  });

  assert.deepEqual(fromPolicy.execution.blockedCapabilityTiers, ["fast"]);
  assert.equal(
    fromPolicy.execution.stages["work-implementation"]?.maxTurns,
    60,
  );
  assert.equal(fromPolicy.stages["spec-verify"]?.mode, "off");

  const merged = loadConfigStrict({
    schemaVersion: 1,
    execution: {
      policy: { blockedCapabilityTiers: ["fast"] },
      blockedCapabilityTiers: ["fast", "balanced"],
      stageOverrides: { "code-review": { maxTurns: 30 } },
      stages: { "code-review": { maxTurns: 25 } },
    },
  });
  assert.deepEqual(merged.execution.blockedCapabilityTiers, [
    "fast",
    "balanced",
  ]);
  assert.equal(merged.execution.stages["code-review"]?.maxTurns, 25);

  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        execution: {
          policy: { blockedCapabilityTiers: ["not-a-tier"] },
        },
      }),
    /execution\.policy\.blockedCapabilityTiers/u,
  );

  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        execution: {
          policy: "invalid",
        },
      }),
    /execution\.policy/u,
  );
});

test("checks.ratchets.bidiUnicodeExclude parses string globs and defaults to empty", () => {
  const defaulted = loadConfigStrict({ schemaVersion: 1 });
  assert.deepEqual(defaulted.checks.ratchets.bidiUnicodeExclude, []);

  const configured = loadConfigStrict({
    schemaVersion: 1,
    checks: {
      ratchets: {
        bidiUnicode: "error",
        bidiUnicodeExclude: ["courses/**", "sources/**"],
      },
    },
  });
  assert.equal(configured.checks.ratchets.bidiUnicode, "error");
  assert.deepEqual(configured.checks.ratchets.bidiUnicodeExclude, [
    "courses/**",
    "sources/**",
  ]);

  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          ratchets: {
            bidiUnicodeExclude: "courses/**",
          },
        },
      }),
    /checks\.ratchets\.bidiUnicodeExclude/u,
  );
});
