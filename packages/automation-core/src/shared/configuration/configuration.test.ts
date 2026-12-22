import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { compileSchemaFromFile } from "#shared/runtime/index.ts";
import {
  applyVerifierRoutingPolicy,
  CAPABILITY_TIERS,
  ConfigValidationError,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  DEFAULT_POLICY_CASCADE_CONFIG,
  DEFAULT_SEMANTIC_CLASSIFIER_CONFIG,
  DEFAULT_STAGE_INCREMENTAL_CONFIG,
  DEFAULT_STAGE_ROUTING,
  loadConfig,
  loadConfigStrict,
  MODEL_CATALOG,
  MODEL_CATALOG_UPDATED_AT,
  parseAutomationConfig,
  requireCatalogModel,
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
  let repoRoot = import.meta.dirname;
  while (
    repoRoot !== path.dirname(repoRoot) &&
    !existsSync(path.join(repoRoot, "automation.json"))
  ) {
    repoRoot = path.dirname(repoRoot);
  }
  const repoAutomationJson = readFileSync(
    path.join(repoRoot, "automation.json"),
    "utf8",
  );
  assert.deepEqual(
    loadConfigStrict(repoAutomationJson).execution.blockedCapabilityTiers,
    ["fast"],
  );
  assert.equal(DEFAULT_AUTOMATION_CONFIG.compute.agentRunner, "ubuntu-24.04");
  assert.equal(DEFAULT_AUTOMATION_CONFIG.compute.controlRunner, "ubuntu-slim");
  assert.equal(
    DEFAULT_AUTOMATION_CONFIG.compute.tokenBrokerRunner,
    "ubuntu-slim",
  );
  assert.equal(
    DEFAULT_AUTOMATION_CONFIG.checks.ratchets.banIfFormatPacking,
    "error",
  );
});

test("switches honor canonical exact true matching and fail-closed defaults", () => {
  const defaultSwitches = resolveEffectiveSwitches({});
  assert.equal(defaultSwitches.automationLanesEnabled, false);
  assert.equal(defaultSwitches.automationLanesRepoEnabled, false);
  assert.equal(defaultSwitches.meteredApiKeysEnabled, false);
  assert.equal(
    defaultSwitches.resolvedFrom.METERED_API_KEYS_ENABLED,
    "default",
  );

  const canonicalEnabled = resolveEffectiveSwitches({
    AUTOMATION_LANES_ENABLED: "true",
    AUTOMATION_LANES_REPO_ENABLED: "true",
    METERED_API_KEYS_ENABLED: "true",
  });
  assert.equal(canonicalEnabled.automationLanesEnabled, true);
  assert.equal(canonicalEnabled.automationLanesRepoEnabled, true);
  assert.equal(canonicalEnabled.meteredApiKeysEnabled, true);
  assert.equal(
    canonicalEnabled.resolvedFrom.METERED_API_KEYS_ENABLED,
    "canonical",
  );

  const nonTrueIgnored = resolveEffectiveSwitches({
    AUTOMATION_LANES_ENABLED: "1",
    METERED_API_KEYS_ENABLED: "false",
  });
  assert.equal(nonTrueIgnored.automationLanesEnabled, false);
  assert.equal(nonTrueIgnored.meteredApiKeysEnabled, false);
  assert.equal(
    nonTrueIgnored.resolvedFrom.METERED_API_KEYS_ENABLED,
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

test("loader enforces canonical automation.json and rejects unknown top-level sections", () => {
  const canonical = parseAutomationConfig({
    sourcePath: "automation.json",
    raw: {
      schemaVersion: 1,
      checks: {
        ratchets: {
          bidiUnicode: true,
        },
      },
    },
  });
  if (!canonical.ok) {
    assert.fail("Expected canonical automation.json config to parse");
  }
  assert.equal(canonical.sourceFormat, "automation");
  assert.equal(canonical.config.checks.ratchets.bidiUnicode, "error");
  assert.equal(canonical.warnings.length, 0);

  assert.throws(
    () =>
      loadConfigStrict({
        unknownLegacySection: { enabled: true },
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
  const balancedAnthropic = requireCatalogModel({
    tier: "balanced",
    provider: "anthropic",
  });
  const frontierAnthropic = requireCatalogModel({
    tier: "frontier",
    provider: "anthropic",
  });
  const result = applyVerifierRoutingPolicy(
    {
      ...DEFAULT_AUTOMATION_CONFIG.execution.stages,
      "code-review": {
        enabled: true,
        profile: { capabilityTier: "fast" },
        effort: "medium",
        model: balancedAnthropic.id,
      },
    },
    {
      minimumTier: "balanced",
      requireDistinctVerifierProvider: true,
      implementerModelId: frontierAnthropic.id,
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
    balancedAnthropic.id,
  );
});

test("MODEL_CATALOG wires synced catalog-data entries and requireCatalogModel fails closed", () => {
  assert.match(MODEL_CATALOG_UPDATED_AT, /^\d{4}-\d{2}-\d{2}$/u);
  assert.ok(MODEL_CATALOG.length > 0);

  for (const tier of ["frontier", "balanced", "fast"] as const) {
    const entry = requireCatalogModel({ tier, provider: "anthropic" });
    assert.equal(entry.provider, "anthropic");
    assert.equal(entry.tier, tier);
    assert.equal(entry.defaultMaxContextTokens, 1_000_000);
    assert.equal(entry.supportsEffort, true);
    assert.equal(
      resolveCatalogModel({ tier, harness: "claude-code" })?.id,
      entry.id,
    );
    assert.equal(resolveCatalogModel({ tier })?.id, entry.id);
  }

  assert.throws(
    () => requireCatalogModel({ tier: "balanced", harness: "claude-code" }, []),
    /No catalog model matched/u,
  );
  assert.throws(
    () =>
      requireCatalogModel({ tier: "frontier", provider: "anthropic" }, [
        {
          id: "only-fast",
          provider: "ollama",
          tier: "fast",
          supportsEffort: false,
          defaultMaxContextTokens: 131_072,
        },
      ]),
    /No catalog model matched/u,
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
  assert.equal(
    configured.checks.staticAnalysis?.tools?.hadolint?.enabled,
    false,
  );
  assert.equal(
    configured.checks.staticAnalysis?.tools?.biome?.includePlugins,
    false,
  );

  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          staticAnalysis: {
            tools: { "not-a-tool": { enabled: false } },
          },
        },
      }),
    /checks\.staticAnalysis\.tools\.not-a-tool/u,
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
        checkJsonschema: true,
        checkJsonschemaFiles: "automation.json",
        policyRatchets: true,
        policyRatchetsMode: "enforcing",
        maxFileLines: true,
        maxFileLinesStrictRatchet: true,
        yamlfmt: true,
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
  assert.equal(configured.checks.runChecks?.yamlfmt, true);
  assert.equal(configured.checks.runChecks?.ty, false);
  assert.equal(configured.checks.runChecks?.hadolintMode, "advisory");
  assert.equal(configured.checks.runChecks?.tombi, false);

  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          runChecks: {
            tyMode: "invalid-mode",
          },
        },
      }),
    /checks\.runChecks\.tyMode/u,
  );

  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          runChecks: {
            unknownKnob: true,
          },
        },
      }),
    /checks\.runChecks\.unknownKnob/u,
  );
});

test("incremental stage configuration parses on both stages and execution.stages and validates against automation.schema.json", () => {
  let repoRoot = import.meta.dirname;
  while (
    repoRoot !== path.dirname(repoRoot) &&
    !existsSync(path.join(repoRoot, "schemas/v1/automation.schema.json"))
  ) {
    repoRoot = path.dirname(repoRoot);
  }
  const validate = compileSchemaFromFile(
    path.join(repoRoot, "schemas/v1/automation.schema.json"),
  );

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
  assert.equal(
    parsed.execution.stages["code-review"]?.incremental?.followUpMode,
    "delta-focused",
  );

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
  assert.equal(
    execOnly.execution.stages["code-review"]?.incremental?.convergeAfterRound,
    3,
  );
  assert.equal(
    execOnly.stages["code-review"]?.incremental?.followUpMode,
    "blocking-only",
  );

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
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        stages: {
          "code-review": {
            incremental: { enabled: true, followUpMode: "invalid" },
          },
        },
      }),
    /stages\.code-review\.incremental\.followUpMode/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        stages: {
          "code-review": {
            incremental: { enabled: true, unknownField: 1 },
          },
        },
      }),
    /stages\.code-review\.incremental\.unknownField/u,
  );
});

test("checks.codeql and checks.prContract parse, validate against schema, and reject invalid fields", () => {
  let repoRoot = import.meta.dirname;
  while (
    repoRoot !== path.dirname(repoRoot) &&
    !existsSync(path.join(repoRoot, "schemas/v1/automation.schema.json"))
  ) {
    repoRoot = path.dirname(repoRoot);
  }
  const validate = compileSchemaFromFile(
    path.join(repoRoot, "schemas/v1/automation.schema.json"),
  );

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
        linkageLabel: "needs-issue-linkage",
        linkageMode: "enforce",
        issueRefPattern: "#[0-9]+",
        prTemplatePath: ".github/PULL_REQUEST_TEMPLATE.md",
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
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: { codeql: { languages: ["actions", "actions"] } },
      }),
    /checks\.codeql\.languages\[1\]/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: { codeql: { maxAgeDays: 0 } },
      }),
    /checks\.codeql\.maxAgeDays/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: { prContract: { draft: "maybe" } },
      }),
    /checks\.prContract\.draft/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: { prContract: { unknownKey: true } },
      }),
    /checks\.prContract\.unknownKey/u,
  );
});

test("DEFAULT_STAGE_INCREMENTAL_CONFIG defaults enabled=true with per-repo opt-out, and policyCascade + semanticClassifier validate against schema", () => {
  assert.equal(DEFAULT_STAGE_INCREMENTAL_CONFIG.enabled, true);
  assert.equal(DEFAULT_STAGE_INCREMENTAL_CONFIG.partitionCache, true);
  assert.equal(DEFAULT_STAGE_INCREMENTAL_CONFIG.convergeAfterRound, 2);
  assert.equal(DEFAULT_POLICY_CASCADE_CONFIG.enabled, true);
  assert.equal(DEFAULT_SEMANTIC_CLASSIFIER_CONFIG.mode, "advisory");

  let repoRoot = import.meta.dirname;
  while (
    repoRoot !== path.dirname(repoRoot) &&
    !existsSync(path.join(repoRoot, "schemas/v1/automation.schema.json"))
  ) {
    repoRoot = path.dirname(repoRoot);
  }
  const validate = compileSchemaFromFile(
    path.join(repoRoot, "schemas/v1/automation.schema.json"),
  );

  const doc = {
    schemaVersion: 1,
    policyCascade: {
      enabled: true,
      repoPolicyPath: "docs/review/policy.md",
      nestedFilename: "REVIEW-POLICY.md",
      failClosedOnSelfEdit: true,
      breakGlassLabels: ["break-glass", "auto-revert"],
    },
    stages: {
      "code-review": {
        incremental: { enabled: false },
      },
      "merge-risk": {
        enabled: true,
        mode: "tiered",
        semanticClassifier: {
          enabled: true,
          mode: "advisory",
          confidenceThreshold: 0.75,
          allowScopeDeltaCarryForward: true,
        },
      },
    },
  };
  assert.equal(validate(doc), true, JSON.stringify(validate.errors));

  const parsed = loadConfigStrict(doc);
  assert.equal(parsed.stages["code-review"]?.incremental?.enabled, false);
  assert.equal(parsed.policyCascade?.failClosedOnSelfEdit, true);
  assert.equal(
    parsed.stages["merge-risk"]?.semanticClassifier?.mode,
    "advisory",
  );
  assert.equal(
    parsed.stages["merge-risk"]?.semanticClassifier?.confidenceThreshold,
    0.75,
  );

  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        stages: {
          "merge-risk": {
            semanticClassifier: { mode: "invalid-mode" },
          },
        },
      }),
    /semanticClassifier\.mode/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        policyCascade: { unknownKnob: true },
      }),
    /policyCascade\.unknownKnob/u,
  );
});
