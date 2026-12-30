import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { STATIC_ANALYSIS_TOOL_SETTINGS, STATIC_ANALYSIS_TOOLS } from "#shared/kernel/index.ts";
import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";
import {
  capability,
  executionStage,
  messagesFor,
  rejectedPaths,
  rejectionsOf,
  VERSION_1,
  validate,
} from "#shared/runtime/schema-agreement.fixture.ts";
import {
  documentsFor,
  keysOfDocument,
  namedProperties,
} from "#shared/runtime/schema-documents.fixture.ts";

import {
  DEFAULT_STAGE_ROUTING,
  EFFORT_ESCALATION,
  loadConfig,
  PRE_SANDBOX_ALLOWED_STAGES,
  PRE_SANDBOX_COMMAND_MAX_LENGTH,
  PRE_SANDBOX_COMMAND_PATTERN,
  parseAutomationConfig,
} from "./index.ts";

const SCHEMA_FILE = path.join(findRepoRoot(), "schemas", "v1", "automation.schema.json");

function schemaWithoutRatchets() {
  const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8"));
  delete schema.properties.checks.properties.ratchets;
  return { schema, file: SCHEMA_FILE };
}

const LOADER_SCHEMA = schemaWithoutRatchets();

const DOCUMENTS = documentsFor(LOADER_SCHEMA);

const OUTCOMES = DOCUMENTS.map((document) => ({
  document,
  outcome: parseAutomationConfig({ raw: document }),
}));

const LOADED = new Set(
  OUTCOMES.filter(({ outcome }) => outcome.ok).map(({ document }) => document),
);

test("every value of every setting gets the same verdict from the schema and the loader, except the two that break the rule only the loader has", () => {
  const disputed = DOCUMENTS.filter((document) => validate(document) !== LOADED.has(document));
  assert.deepEqual(disputed, [
    { ...VERSION_1, workAdmission: { lowWater: 499 } },
    { ...VERSION_1, workAdmission: { lowWater: 500 } },
  ]);
});

test("every message about a value that the loader rejects gives a fix and what does not count as one", () => {
  const messages = OUTCOMES.flatMap(({ outcome }) =>
    rejectionsOf(outcome).map(({ message }) => message),
  );
  assert.deepEqual(
    messages.filter((message) => !/\. Fix: .+\. Not a fix: ./u.test(message)),
    [],
  );
});

test("the documents that both accept hold every setting of the schema", () => {
  const accepted = new Set([...LOADED].flatMap(keysOfDocument));
  const missing = namedProperties(LOADER_SCHEMA).filter((key) => !accepted.has(key));
  assert.deepEqual(missing, []);
});

test("the loader reads no setting that the schema lacks", () => {
  const known = new Set(namedProperties(LOADER_SCHEMA));
  const unknown = new Set<string>();
  const watch = (value: unknown): unknown =>
    value === null || typeof value !== "object"
      ? value
      : new Proxy(value, {
          get(target, key) {
            const isSetting = typeof key === "string" && !Array.isArray(target);
            if (isSetting && !known.has(key) && !Object.hasOwn(target, key)) unknown.add(key);
            return watch(Reflect.get(target, key));
          },
        });
  for (const document of LOADED) parseAutomationConfig({ raw: watch(document) });
  assert.deepEqual([...unknown], []);
});

test("the schema has the switch, the mode and the settings of every static-analysis tool", () => {
  const { checks } = LOADER_SCHEMA.schema.properties;
  const runChecks = LOADER_SCHEMA.schema.$defs.runChecksConfig.properties;
  const { tools } = checks.properties.staticAnalysis.properties;
  const lacking = [
    ...STATIC_ANALYSIS_TOOL_SETTINGS.flatMap((name) => [name, `${name}Mode`]).filter(
      (name) => !Object.hasOwn(runChecks, name),
    ),
    ...STATIC_ANALYSIS_TOOLS.filter((tool) => !Object.hasOwn(tools.properties, tool)),
  ];
  assert.deepEqual(lacking, []);
});

const EFFORT_STAGES = Object.keys(DEFAULT_STAGE_ROUTING);

const ACCEPTED: Readonly<Record<string, object>> = {
  "setup with bash preSandboxCommand and installPlaywright": {
    ...VERSION_1,
    setup: {
      preSandboxCommand: "bash public-parts",
      installPlaywright: true,
    },
  },
  "setup with nested bash script path": {
    ...VERSION_1,
    setup: {
      preSandboxCommand: "bash workshop/public-parts",
    },
  },
  "setup with direct executable script and safe flags": {
    ...VERSION_1,
    setup: {
      preSandboxCommand: "./scripts/bootstrap.sh --ci --mode=offline",
      installPlaywright: false,
    },
  },
  "setup with node script": {
    ...VERSION_1,
    setup: {
      preSandboxCommand: "node scripts/bootstrap.mjs",
    },
  },
  "every effort level": {
    ...VERSION_1,
    execution: {
      stages: Object.fromEntries(
        EFFORT_ESCALATION.map((effort, index) => [EFFORT_STAGES[index], { effort }]),
      ),
    },
  },
  "ad-hoc-agent allowVerifyShell opt-out": {
    ...VERSION_1,
    capabilities: {
      "ad-hoc-agent": {
        enabled: true,
        allowVerifyShell: false,
      },
    },
  },
};

for (const [name, config] of Object.entries(ACCEPTED)) {
  test(`the schema and the loader both accept ${name}`, () => {
    assert.equal(validate(config), true, JSON.stringify(validate.errors));
    assert.deepEqual(rejectedPaths(config), []);
  });
}

test("the setup schema matches the command parser and stage allowlist", () => {
  const setupSchema = JSON.parse(
    readFileSync(path.join(path.dirname(SCHEMA_FILE), "setup.schema.json"), "utf8"),
  );
  const command = setupSchema.properties.preSandboxCommand;
  assert.equal(command.maxLength, PRE_SANDBOX_COMMAND_MAX_LENGTH);
  assert.equal(command.pattern, PRE_SANDBOX_COMMAND_PATTERN.source);
  const descriptions = [setupSchema.description, LOADER_SCHEMA.schema.properties.setup.description];
  for (const description of descriptions) {
    const named = [...description.matchAll(/`([a-z]+(?:-[a-z]+)*)`/gu)].map(([, name]) => name);
    assert.deepEqual(named, [...PRE_SANDBOX_ALLOWED_STAGES]);
  }
});

test("a JSON null is a broken document, not a request for the defaults", () => {
  assert.equal(validate(null), false);
  for (const input of [{ raw: null }, { jsonText: "null" }]) {
    assert.equal(parseAutomationConfig(input).ok, false);
  }
  assert.ok(parseAutomationConfig().ok);
  assert.ok(parseAutomationConfig({ sourcePath: "automation.json" }).ok);
});

test("every fix that the message about permitted effects names clears the check", () => {
  for (const entry of [{ allowedEffects: ["read-only"] }, { enabled: false }]) {
    assert.deepEqual(messagesFor(capability(entry)), []);
  }
  assert.equal(messagesFor(capability({ allowedEffects: [], enabled: false })).length, 1);
});

test("escalation never lowers the effort of a stage", () => {
  const escalationAfter = (entry: object) =>
    loadConfig({
      ...VERSION_1,
      execution: { stages: { "pull-request-unblocking": entry } },
    }).execution.stages["pull-request-unblocking"]?.escalationEffort;
  assert.equal(escalationAfter({ effort: "high", escalationEffort: "low" }), "high");
  assert.equal(escalationAfter({ effort: "low" }), "xhigh");
});

test("a stage override keeps the inherited profile fields that it does not name", () => {
  const inherited = {
    workType: "review",
    capabilityTier: "frontier",
    workload: "nightly",
  };
  const profileAfter = (override: object) =>
    loadConfig({
      ...VERSION_1,
      execution: {
        stageOverrides: { "code-review": { profile: inherited } },
        stages: { "code-review": override },
      },
    }).execution.stages["code-review"]?.profile;
  assert.deepEqual(profileAfter({ enabled: true }), inherited);
  assert.deepEqual(profileAfter({ profile: { workload: "hourly" } }), {
    ...inherited,
    workload: "hourly",
  });
});

test("inline refinement and the highest effort reach the resolved config", () => {
  const config = loadConfig({
    ...executionStage({ effort: "max" }),
    implementation: { inlineRefine: { enabled: true } },
  });
  assert.equal(config.implementation.inlineRefine.enabled, true);
  assert.equal(EFFORT_ESCALATION.at(-1), "max");
  assert.equal(config.execution.stages["code-review"]?.effort, "max");
  assert.equal(loadConfig().implementation.inlineRefine.enabled, false);
});
