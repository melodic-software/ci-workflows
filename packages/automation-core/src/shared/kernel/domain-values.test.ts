import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { EFFORT_ESCALATION } from "#shared/configuration/index.ts";
import {
  compileAutomationSchema,
  findRepoRoot,
} from "#shared/runtime/automation-schema.fixture.ts";
import { compileSchemaFromFile } from "#shared/runtime/index.ts";

import {
  ALLOWED_EFFECTS,
  ALLOWED_PREFETCH_HOST_PATTERN_SOURCE,
  AUTH_MODES,
  AUTONOMY_TIERS,
  asWorkItemId,
  CANONICAL_TOOL_PERMISSIONS,
  CAPABILITY_IDS,
  CAPABILITY_METADATA,
  CONFIGURATION_SWITCHES,
  COST_SOURCES,
  DEFAULT_MODEL_LEVEL,
  EFFORT_LEVELS,
  FAILURE_CLASSES,
  HARNESS_IDS,
  HARNESS_PROBLEM_CATEGORIES,
  inferAgentEffectsForStage,
  inferWorkTypeForStage,
  JUDGED_STAGE_IDS,
  LIFECYCLE_EVENT_TYPES,
  MAX_ALLOWED_PREFETCH_HOSTS,
  MAX_PREFETCH_HOST_LENGTH,
  MIN_PREFETCH_HOST_LENGTH,
  MODEL_LEVELS,
  REMEDIATION_KINDS,
  ROUTING_ENFORCEMENTS,
  SECRET_PROVIDERS,
  STAGE_IDS,
  STOP_REASONS,
  SWITCH_KINDS,
  type SwitchKind,
  WORK_TYPES,
} from "./index.ts";

interface JsonObject {
  readonly [key: string]: unknown;
}

function readJson(filePath: string): JsonObject {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as JsonObject;
}

const repoRoot = findRepoRoot();
const schemasDir = path.join(repoRoot, "schemas", "v1");

test("CAPABILITY_METADATA covers all 17 capabilities without any fast-tier stage default", () => {
  assert.equal(CAPABILITY_IDS.length, 17);
  assert.ok(CAPABILITY_IDS.includes("merge-risk-classifier"));
  assert.ok(STAGE_IDS.includes("merge-risk-classifier"));
  assert.equal(CAPABILITY_METADATA["merge-risk-classifier"].workType, "review");
  assert.deepEqual(CAPABILITY_METADATA["merge-risk-classifier"].allowedEffects, ["read-only"]);
  assert.deepEqual(CAPABILITY_METADATA["ad-hoc"].allowedEffects, [
    "read-only",
    "comment",
    "label",
    "branch-push",
    "pull-request-write",
  ]);
  assert.equal(DEFAULT_MODEL_LEVEL, "balanced");
  assert.deepEqual(AUTONOMY_TIERS, [1, 2, 3]);
  assert.deepEqual(CANONICAL_TOOL_PERMISSIONS, ["read", "search", "edit", "write", "shell", "web"]);

  for (const id of CAPABILITY_IDS) {
    const meta = CAPABILITY_METADATA[id];
    assert.equal(meta.id, id);
    assert.notEqual(meta.defaultModelLevel, "fast");
    assert.ok(meta.allowedEffects.length > 0);
  }

  for (const judged of JUDGED_STAGE_IDS) {
    assert.ok(
      judged === "triage-work-item" || STAGE_IDS.includes(judged),
      `Expected judged stage ${judged} to be tracked`,
    );
  }
});

test("domain-values matches every enum in root schemas/v1/*.schema.json", () => {
  const automationSchema = readJson(path.join(schemasDir, "automation.schema.json"));
  const runResultSchema = readJson(path.join(schemasDir, "agent-execution-result.schema.json"));
  const lifecycleSchema = readJson(path.join(schemasDir, "lifecycle-event.schema.json"));
  const promptManifestSchema = readJson(path.join(schemasDir, "prompt-manifest.schema.json"));

  const automationDefs = automationSchema.$defs as JsonObject;
  const runDefs = runResultSchema.$defs as JsonObject;
  const lifecycleProps = lifecycleSchema.properties as JsonObject;
  const manifestProps = promptManifestSchema.properties as JsonObject;

  assert.deepEqual((automationDefs.harnessId as JsonObject).enum, HARNESS_IDS);
  assert.deepEqual((automationDefs.capabilityTier as JsonObject).enum, MODEL_LEVELS);
  assert.deepEqual((automationDefs.effort as JsonObject).enum, EFFORT_ESCALATION);
  assert.deepEqual((automationDefs.workType as JsonObject).enum, WORK_TYPES);
  assert.deepEqual((automationDefs.authMode as JsonObject).enum, AUTH_MODES);
  assert.deepEqual((automationDefs.secretProvider as JsonObject).enum, SECRET_PROVIDERS);
  assert.deepEqual((automationDefs.allowedEffects as JsonObject).enum, ALLOWED_EFFECTS);
  const adHocCapSchema = readJson(path.join(schemasDir, "ad-hoc-capability.schema.json"));
  const adHocCapDefs = adHocCapSchema.$defs as JsonObject;
  assert.deepEqual((adHocCapDefs.allowedEffects as JsonObject).enum, ALLOWED_EFFECTS);
  const hostDef = adHocCapDefs.allowedPrefetchHost as JsonObject;
  const hostsDef = adHocCapDefs.allowedPrefetchHosts as JsonObject;
  assert.equal(hostDef.pattern, ALLOWED_PREFETCH_HOST_PATTERN_SOURCE);
  assert.equal(hostDef.minLength, MIN_PREFETCH_HOST_LENGTH);
  assert.equal(hostDef.maxLength, MAX_PREFETCH_HOST_LENGTH);
  assert.equal(hostsDef.maxItems, MAX_ALLOWED_PREFETCH_HOSTS);

  assert.deepEqual((runDefs.harnessId as JsonObject).enum, HARNESS_IDS);
  assert.deepEqual((runDefs.effort as JsonObject).enum, EFFORT_LEVELS);
  assert.deepEqual((runDefs.stopReason as JsonObject).enum, STOP_REASONS);
  assert.deepEqual((runDefs.failureClass as JsonObject).enum, FAILURE_CLASSES);
  assert.deepEqual((runDefs.harnessProblemCategory as JsonObject).enum, HARNESS_PROBLEM_CATEGORIES);
  assert.deepEqual((runDefs.remediationKind as JsonObject).enum, REMEDIATION_KINDS);
  assert.deepEqual((runDefs.routingEnforcement as JsonObject).enum, ROUTING_ENFORCEMENTS);
  assert.deepEqual((runDefs.costSource as JsonObject).enum, COST_SOURCES);

  assert.deepEqual((lifecycleProps.eventType as JsonObject).enum, LIFECYCLE_EVENT_TYPES);
  assert.deepEqual((manifestProps.capability as JsonObject).enum, CAPABILITY_IDS);
  assert.deepEqual(
    ((manifestProps.allowedEffects as JsonObject).items as JsonObject).enum,
    ALLOWED_EFFECTS,
  );
});

test("agent-execution-result schema rejects a missing judgeProvenance", () => {
  const runResultValidator = compileSchemaFromFile(
    path.join(schemasDir, "agent-execution-result.schema.json"),
  );
  const baseResult = {
    schemaVersion: 1,
    runId: "run-123",
    stage: "code-review",
    status: "pass",
    harness: "claude-code",
    provider: "anthropic",
    model: "claude-opus-4-6",
    routing: {
      workType: "review",
      capabilityTier: "balanced",
      enforcement: "catalog-enforced",
    },
    stopReason: "completed",
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      contextWindowTokens: 200000,
    },
    cost: { amountUsd: 0.01, source: "cli-reported" },
    durationMs: 1200,
    turnsUsed: 1,
    recordedAt: "2026-12-13T18:00:00Z",
  };
  assert.equal(runResultValidator(baseResult), false);
  assert.equal(
    runResultValidator({
      ...baseResult,
      judgeProvenance: {
        catalogSha: "0123456789abcdef0123456789abcdef01234567",
        resolvedModelId: "claude-opus-4-6",
        rubricHash: "abcdef0123456789".repeat(4),
      },
    }),
    true,
  );
});

test("automation schema accepts integer per-file workflow input limits and rejects others", () => {
  const validate = compileAutomationSchema();
  const withLimit = (limit: unknown): JsonObject => ({
    schemaVersion: 1,
    checks: {
      ratchets: {
        maxWorkflowInputsByFile: {
          ".github/workflows/merge-pull-request.yml": limit,
        },
      },
    },
  });
  assert.equal(validate(withLimit(13)), true);
  assert.equal(validate(withLimit(13.5)), false);
  assert.equal(validate(withLimit("13")), false);
});

test("CONFIGURATION_SWITCHES matches all 10 canonical switches, kinds, and unset states from standards switches.json", () => {
  const expectedKinds = [
    "safety-brake",
    "cost-gate",
    "capability-opt-in",
    "stage-opt-out",
    "circuit-breaker",
  ] as const satisfies readonly SwitchKind[];
  assert.deepEqual(SWITCH_KINDS, expectedKinds);

  assert.deepEqual(CONFIGURATION_SWITCHES, [
    {
      name: "AUTOMATION_LANES_ENABLED",
      scope: "organization",
      kind: "safety-brake",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
    },
    {
      name: "AUTOMATION_LANES_REPO_ENABLED",
      scope: "repository",
      kind: "safety-brake",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
    },
    {
      name: "DEPENDABOT_REVIEW_ENABLED",
      scope: "repository",
      kind: "capability-opt-in",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
    },
    {
      name: "QUEUE_REUSE_ENABLED",
      scope: "organization",
      overrideScopes: ["repository"],
      kind: "capability-opt-in",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
    },
    {
      name: "METERED_API_KEYS_ENABLED",
      scope: "organization",
      kind: "cost-gate",
      polarity: "enabled",
      failClosed: true,
      unsetState: "disabled",
      activationValue: "true",
    },
    {
      name: "PR_REVIEW_DISABLED",
      scope: "repository",
      overrideScopes: ["organization"],
      kind: "stage-opt-out",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
    },
    {
      name: "SECURITY_REVIEW_DISABLED",
      scope: "repository",
      overrideScopes: ["organization"],
      kind: "stage-opt-out",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
    },
    {
      name: "ANTHROPIC_PROVIDER_DISABLED",
      scope: "organization",
      overrideScopes: ["repository"],
      kind: "circuit-breaker",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
    },
    {
      name: "OPENAI_PROVIDER_DISABLED",
      scope: "organization",
      overrideScopes: ["repository"],
      kind: "circuit-breaker",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
    },
    {
      name: "GOOGLE_PROVIDER_DISABLED",
      scope: "organization",
      overrideScopes: ["repository"],
      kind: "circuit-breaker",
      polarity: "disabled",
      failClosed: false,
      unsetState: "enabled",
      activationValue: "true",
    },
  ]);
});

test("inferAgentEffectsForStage enables write effects for coding stages and keeps reviews read-only", () => {
  assert.deepEqual(inferAgentEffectsForStage("code-review"), ["read-only"]);
  assert.deepEqual(inferAgentEffectsForStage("security-review"), ["read-only"]);
  assert.deepEqual(inferAgentEffectsForStage("exploration"), ["read-only"]);
  assert.deepEqual(inferAgentEffectsForStage("work-triage"), ["read-only"]);
  assert.ok(inferAgentEffectsForStage("work-implementation").includes("branch-push"));
  assert.ok(inferAgentEffectsForStage("pull-request-unblocking").includes("branch-push"));
  assert.ok(inferAgentEffectsForStage("unblock").includes("pull-request-write"));
  assert.ok(inferAgentEffectsForStage("code-simplification").includes("branch-push"));
  assert.deepEqual(inferAgentEffectsForStage("ad-hoc-agent"), ["read-only"]);
  assert.equal(inferWorkTypeForStage("ad-hoc-agent"), "coding");
});

test("asWorkItemId trims whitespace and rejects blank input with RangeError", () => {
  assert.equal(asWorkItemId(" 123 "), "123");
  assert.equal(asWorkItemId(42), "42");
  assert.throws(() => asWorkItemId(" "), RangeError);
  assert.throws(() => asWorkItemId(""), RangeError);
});
