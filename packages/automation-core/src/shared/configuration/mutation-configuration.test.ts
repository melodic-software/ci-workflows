import assert from "node:assert/strict";
import test from "node:test";

import { assertConfigRejected } from "#shared/runtime/configuration.fixture.ts";

import { DEFAULT_STAGE_ROUTING, loadConfigStrict } from "./index.ts";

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
