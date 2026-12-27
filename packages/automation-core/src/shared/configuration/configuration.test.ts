import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  CONFIGURATION_SWITCHES as KERNEL_CONFIGURATION_SWITCHES,
  SWITCH_KINDS,
} from "#shared/kernel/index.ts";
import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";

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
