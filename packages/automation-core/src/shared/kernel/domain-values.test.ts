import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import {
  ALLOWED_EFFECTS,
  AUTH_MODES,
  AUTONOMY_TIERS,
  BOT_ACTORS,
  CAPABILITY_IDS,
  CAPABILITY_METADATA,
  CAPABILITY_TIERS,
  CONFIGURATION_SWITCHES,
  COST_SOURCES,
  DEFAULT_CAPABILITY_TIER,
  EFFORT_LEVELS,
  FAILURE_CLASSES,
  HARNESS_IDS,
  inferAgentEffectsForStage,
  JUDGED_STAGE_IDS,
  LIFECYCLE_EVENT_TYPES,
  POLARITIES,
  PROVIDER_IDS,
  REMEDIATION_KINDS,
  ROUTING_ENFORCEMENTS,
  SCOPES,
  SECRET_PROVIDERS,
  STAGE_IDS,
  STOP_REASONS,
  SWITCH_KINDS,
  UNSET_STATES,
  WORK_TYPES,
} from "./index.ts";

interface JsonObject {
  readonly [key: string]: unknown;
}

interface SchemaValidator {
  (data: unknown): boolean;
  errors?: readonly JsonObject[] | null | undefined;
}

function findRepoRoot(startDir: string): string {
  let current = startDir;
  for (let depth = 0; depth < 12; depth += 1) {
    if (
      fs.existsSync(path.join(current, "schemas", "v1")) &&
      fs.existsSync(path.join(current, "package.json"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error(`Unable to locate repository root from ${startDir}`);
}

function readJson(filePath: string): JsonObject {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as JsonObject;
}

function createAjv2020(): {
  readonly compile: (schema: JsonObject) => SchemaValidator;
} {
  const require = createRequire(import.meta.url);
  const mod = require("ajv/dist/2020.js") as
    | {
        default?: new (
          opts: JsonObject,
        ) => {
          addFormat?: (name: string, validator: RegExp) => void;
          compile: (schema: JsonObject) => SchemaValidator;
        };
      }
    | (new (
        opts: JsonObject,
      ) => {
        addFormat?: (name: string, validator: RegExp) => void;
        compile: (schema: JsonObject) => SchemaValidator;
      });
  const AjvConstructor = typeof mod === "function" ? mod : mod?.default;
  if (AjvConstructor === undefined) {
    throw new Error("Ajv 2020 constructor is required for schema tests");
  }
  const ajv = new AjvConstructor({ allErrors: true, strict: false });
  attachFormats(require, ajv);
  return { compile: (schema) => ajv.compile(schema) };
}

function attachFormats(
  require: NodeRequire,
  ajv: { addFormat?: (name: string, validator: RegExp) => void },
): void {
  let loadedAjvFormats = false;
  try {
    const mod = require("ajv-formats") as
      | ((instance: unknown) => void)
      | { default?: (instance: unknown) => void };
    const addFormats = typeof mod === "function" ? mod : mod.default;
    if (addFormats !== undefined) {
      addFormats(ajv);
      loadedAjvFormats = true;
      return;
    }
  } catch {
    loadedAjvFormats = false;
  }
  if (!loadedAjvFormats && ajv.addFormat !== undefined) {
    ajv.addFormat("uri", /^https?:\/\/\S+$/u);
    ajv.addFormat("date-time", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u);
  }
}

const repoRoot = findRepoRoot(import.meta.dirname);
const schemasDir = path.join(repoRoot, "schemas", "v1");

test("CAPABILITY_METADATA covers all 15 capabilities without any fast-tier stage default", () => {
  assert.equal(CAPABILITY_IDS.length, 15);
  assert.equal(DEFAULT_CAPABILITY_TIER, "balanced");
  assert.deepEqual(AUTONOMY_TIERS, [1, 2, 3]);

  for (const id of CAPABILITY_IDS) {
    const meta = CAPABILITY_METADATA[id];
    assert.equal(meta.id, id);
    assert.notEqual(meta.defaultCapabilityTier, "fast");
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
  const automationSchema = readJson(
    path.join(schemasDir, "automation.schema.json"),
  );
  const runResultSchema = readJson(
    path.join(schemasDir, "agent-execution-result.schema.json"),
  );
  const lifecycleSchema = readJson(
    path.join(schemasDir, "lifecycle-event.schema.json"),
  );
  const promptManifestSchema = readJson(
    path.join(schemasDir, "prompt-manifest.schema.json"),
  );

  const automationDefs = automationSchema.$defs as JsonObject;
  const runDefs = runResultSchema.$defs as JsonObject;
  const lifecycleProps = lifecycleSchema.properties as JsonObject;
  const manifestProps = promptManifestSchema.properties as JsonObject;

  assert.deepEqual((automationDefs.harnessId as JsonObject).enum, HARNESS_IDS);
  assert.deepEqual(
    (automationDefs.capabilityTier as JsonObject).enum,
    CAPABILITY_TIERS,
  );
  assert.deepEqual((automationDefs.effort as JsonObject).enum, EFFORT_LEVELS);
  assert.deepEqual((automationDefs.workType as JsonObject).enum, WORK_TYPES);
  assert.deepEqual((automationDefs.authMode as JsonObject).enum, AUTH_MODES);
  assert.deepEqual(
    (automationDefs.secretProvider as JsonObject).enum,
    SECRET_PROVIDERS,
  );
  assert.deepEqual(
    (automationDefs.allowedEffects as JsonObject).enum,
    ALLOWED_EFFECTS,
  );

  assert.deepEqual((runDefs.harnessId as JsonObject).enum, HARNESS_IDS);
  assert.deepEqual((runDefs.stopReason as JsonObject).enum, STOP_REASONS);
  assert.deepEqual((runDefs.failureClass as JsonObject).enum, FAILURE_CLASSES);
  assert.deepEqual(
    (runDefs.remediationKind as JsonObject).enum,
    REMEDIATION_KINDS,
  );
  assert.deepEqual(
    (runDefs.routingEnforcement as JsonObject).enum,
    ROUTING_ENFORCEMENTS,
  );
  assert.deepEqual((runDefs.costSource as JsonObject).enum, COST_SOURCES);

  assert.deepEqual(
    (lifecycleProps.eventType as JsonObject).enum,
    LIFECYCLE_EVENT_TYPES,
  );
  assert.deepEqual(
    (manifestProps.capability as JsonObject).enum,
    CAPABILITY_IDS,
  );
  assert.deepEqual(
    ((manifestProps.allowedEffects as JsonObject).items as JsonObject).enum,
    ALLOWED_EFFECTS,
  );
});

test("domain-values matches standards enums and switches when standards repo exists", () => {
  const standardsDir = [path.join(path.dirname(repoRoot), "standards")].find(
    (dir) =>
      fs.existsSync(
        path.join(dir, "schemas", "v1", "domain-enums.schema.json"),
      ),
  );
  if (standardsDir === undefined) {
    assert.ok(CONFIGURATION_SWITCHES.length >= 10);
    return;
  }

  const domainEnums = readJson(
    path.join(standardsDir, "schemas", "v1", "domain-enums.schema.json"),
  );
  const defs = domainEnums.$defs as JsonObject;
  assert.deepEqual((defs.harness as JsonObject).enum, HARNESS_IDS);
  assert.deepEqual((defs.provider as JsonObject).enum, PROVIDER_IDS);
  assert.deepEqual((defs.capabilityTier as JsonObject).enum, CAPABILITY_TIERS);
  assert.deepEqual((defs.effort as JsonObject).enum, EFFORT_LEVELS);
  assert.deepEqual((defs.workType as JsonObject).enum, WORK_TYPES);
  assert.deepEqual(
    (defs.remediationKind as JsonObject).enum,
    REMEDIATION_KINDS,
  );
  assert.deepEqual((defs.authMode as JsonObject).enum, AUTH_MODES);
  assert.deepEqual((defs.secretProvider as JsonObject).enum, SECRET_PROVIDERS);
  assert.deepEqual((defs.allowedEffect as JsonObject).enum, ALLOWED_EFFECTS);
  assert.deepEqual((defs.stopReason as JsonObject).enum, STOP_REASONS);
  assert.deepEqual((defs.scope as JsonObject).enum, SCOPES);
  assert.deepEqual((defs.polarity as JsonObject).enum, POLARITIES);
  assert.deepEqual((defs.unsetState as JsonObject).enum, UNSET_STATES);
  assert.deepEqual((defs.switchKind as JsonObject).enum, SWITCH_KINDS);

  const switchesFile = readJson(
    path.join(
      standardsDir,
      "components",
      "configuration-switches",
      "switches.json",
    ),
  );
  const catalogSwitches = switchesFile.switches as readonly JsonObject[];
  assert.equal(CONFIGURATION_SWITCHES.length, catalogSwitches.length);
  for (let i = 0; i < catalogSwitches.length; i += 1) {
    assert.equal(CONFIGURATION_SWITCHES[i]?.name, catalogSwitches[i]?.name);
    assert.equal(CONFIGURATION_SWITCHES[i]?.scope, catalogSwitches[i]?.scope);
    assert.equal(
      CONFIGURATION_SWITCHES[i]?.polarity,
      catalogSwitches[i]?.polarity,
    );
    assert.equal(
      CONFIGURATION_SWITCHES[i]?.failClosed,
      catalogSwitches[i]?.failClosed,
    );
  }
});

test("bot actors preserve exact verified GitHub App IDs", () => {
  assert.equal(BOT_ACTORS.DEPENDABOT.id, 49699333);
  assert.equal(BOT_ACTORS.WEB_FLOW.id, 19864447);
  assert.equal(BOT_ACTORS.CODEX_CONNECTOR.id, 199175422);
});

test("spec-verify and agent-execution-result schemas reject missing proof or judgeProvenance", () => {
  const ajv = createAjv2020();

  const specVerifyValidator = ajv.compile(
    readJson(path.join(schemasDir, "spec-verify.schema.json")),
  );
  const validSpecVerify = {
    verdict: "pass",
    head_sha: "0123456789abcdef0123456789abcdef01234567",
    summary: "All acceptance criteria verified.",
    criteria_checked: [
      {
        criterion: "Schema rejects missing evidence",
        status: "pass",
        proof_command: "node --test domain-values.test.ts",
        exit_code: 0,
        evidence: "1 passed, 0 failed",
      },
    ],
  };
  assert.equal(specVerifyValidator(validSpecVerify), true);
  assert.equal(
    specVerifyValidator({
      ...validSpecVerify,
      criteria_checked: [
        { ...validSpecVerify.criteria_checked[0], evidence: "   " },
      ],
    }),
    false,
  );
  assert.equal(
    specVerifyValidator({ ...validSpecVerify, criteria_checked: [] }),
    false,
  );

  const runResultValidator = ajv.compile(
    readJson(path.join(schemasDir, "agent-execution-result.schema.json")),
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

test("inferAgentEffectsForStage enables write effects for coding stages and keeps reviews read-only", () => {
  assert.deepEqual(inferAgentEffectsForStage("code-review"), ["read-only"]);
  assert.deepEqual(inferAgentEffectsForStage("security-review"), ["read-only"]);
  assert.deepEqual(inferAgentEffectsForStage("exploration"), ["read-only"]);
  assert.deepEqual(inferAgentEffectsForStage("work-triage"), ["read-only"]);
  assert.ok(
    inferAgentEffectsForStage("work-implementation").includes("branch-push"),
  );
  assert.ok(
    inferAgentEffectsForStage("pull-request-unblocking").includes(
      "branch-push",
    ),
  );
  assert.ok(
    inferAgentEffectsForStage("unblock").includes("pull-request-write"),
  );
  assert.ok(
    inferAgentEffectsForStage("code-simplification").includes("branch-push"),
  );
});
