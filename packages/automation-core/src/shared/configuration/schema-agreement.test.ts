import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { ALLOWED_EFFECTS } from "#shared/kernel/index.ts";
import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";
import {
  activity,
  capability,
  executionStage,
  messagesFor,
  rejectedPaths,
  rejectionsOf,
  stage,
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

const EFFORT_STAGES = Object.keys(DEFAULT_STAGE_ROUTING);

const ACCEPTED: Readonly<Record<string, object>> = {
  "version 1": VERSION_1,
  "a list of tools": { ...VERSION_1, checks: { tools: ["biome"] } },
  "a pre-PR parity check command": {
    ...VERSION_1,
    checks: { prePrCommand: "bash scripts/pre-pr-check.sh" },
  },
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
  "an active-author cooldown on pull-request-unblocking": stage("pull-request-unblocking", {
    activeAuthorCooldownMinutes: 20,
  }),
  "a disabled active-author cooldown on execution stage": {
    ...VERSION_1,
    execution: {
      stages: {
        "pull-request-unblocking": { activeAuthorCooldownMinutes: 0 },
      },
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
  "a mode of spec-verify": stage("spec-verify", { mode: "advisory" }),
  "a mode of another stage": stage("merge-risk", { mode: "tiered" }),
  "a full profile": executionStage({
    profile: {
      workType: "review",
      capabilityTier: "frontier",
      workload: "nightly",
    },
  }),
  "every effect": capability({ allowedEffects: [...ALLOWED_EFFECTS] }),
  "an activity without a switch": activity({ effect: "comment" }),
  "ad-hoc-agent allowedPrefetchHosts": {
    ...VERSION_1,
    capabilities: {
      "ad-hoc-agent": {
        enabled: true,
        allowedPrefetchHosts: ["threejs.org", "pixijs.com"],
      },
    },
  },
  "empty ad-hoc-agent allowedPrefetchHosts": {
    ...VERSION_1,
    capabilities: {
      "ad-hoc-agent": {
        allowedPrefetchHosts: [],
      },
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
  "every setting of spec-verify in the execution stages": {
    ...VERSION_1,
    execution: {
      stages: { "spec-verify": { mode: "advisory", effort: "high" } },
    },
  },
  "inline refinement": {
    ...VERSION_1,
    implementation: { inlineRefine: { enabled: true } },
  },
  "conventions configuration": {
    ...VERSION_1,
    conventions: {
      home: "config",
      standardsRepository: "melodic-software/standards",
      sourceControl: {
        subjectPattern: "^(feat|fix): .+",
        workspaceEnvironmentDown: false,
      },
      commentPolicy: {
        posture: "necessary",
        lint: "report",
        docScope: "public",
      },
      ecosystems: {
        node: { runtime: "24" },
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

const EFFECTS =
  "read-only, comment, label, issue-write, branch-push, pull-request-write, merge-queue";

const MESSAGES: Readonly<Record<string, readonly [object, string]>> = {
  "another version": [
    { schemaVersion: 2 },
    'Expected "schemaVersion": 1, found 2. Fix: write the file as schemas/v1/automation.schema.json in melodic-software/ci-workflows describes and set "schemaVersion": 1. Not a fix: changing only the number while other settings follow another version',
  ],
  "a missing effect": [
    activity({ enabled: true }),
    `Invalid effect: found nothing. Fix: use one of ${EFFECTS}. Not a fix: naming a wider effect than the work needs`,
  ],
  "an empty list of effects": [
    capability({ allowedEffects: [] }),
    `Expected a non-empty list of distinct effects, found a list with 0 item(s). Fix: use ${EFFECTS}; to permit none, replace it with "enabled": false. Not a fix: deleting the list to disable the capability, because the broker's limit for that capability still applies`,
  ],
  "an object of tools": [
    { ...VERSION_1, checks: { tools: { biome: true } } },
    "Expected a list that names each tool for agent runs once, found an object with 1 key(s). Fix: list any of shfmt, typos, ruff, shellcheck, zip, markdownlint-cli2, pyright, pytest, biome, ast-grep, golangci-lint, osv-scanner, knip, actionlint, zizmor, gitleaks, ty, hadolint, yamllint, tombi in square brackets. Not a fix: switching a check on or off here, because this list only names what agent runs install",
  ],
  "a setting in the wrong section": [
    stage("code-review", { effort: "high" }),
    '"effort" is not a setting of stages.code-review. Fix: move it to execution.stages.code-review. Not a fix: deleting the setting, because the default then applies',
  ],
  "a number above the limit": [
    executionStage({ maxTurns: 201 }),
    "Expected a whole number from 1 to 200, found 201. Fix: use a number in that range. Not a fix: deleting the setting, because the default then applies",
  ],
  "an empty list of triggers": [
    executionStage({ escalateOn: [] }),
    "Expected at least one item, found an empty list. Fix: add an item, or delete the setting if it is optional. Not a fix: an item that names nothing",
  ],
  "an empty list item": [
    executionStage({ skipPaths: ["docs/**", ""] }),
    "Expected text, found an empty item. Fix: write the missing text, or delete the item. Not a fix: a placeholder",
  ],
  "a mode with a space after it": [
    { ...VERSION_1, checks: { staticAnalysis: { mode: "enforcing " } } },
    'Invalid static analysis mode: found "enforcing ". Fix: use one of auto, enforcing, advisory. Not a fix: deleting the setting, because the default then applies',
  ],
  "a server name of another form": [
    {
      ...VERSION_1,
      execution: { mcpServers: [{ name: "a_b", transport: "stdio" }] },
    },
    'Expected lower-case words joined by single hyphens, found "a_b". Fix: write it in that form. Not a fix: deleting it, because every server needs one',
  ],
  "a custom check without a command": [
    { ...VERSION_1, checks: { customChecks: [{ id: "a" }] } },
    "Expected text with at least one character that is not a space, found nothing. Fix: write it in that form. Not a fix: deleting it, because it is required here",
  ],
  "a section that is not an object": [
    { ...VERSION_1, implementation: true },
    "Expected implementation to be an object, found true. Fix: write its settings in braces, as schemas/v1/automation.schema.json in melodic-software/ci-workflows names them. Not a fix: deleting it, because none of its settings then apply",
  ],
};

for (const [name, [config, message]] of Object.entries(MESSAGES)) {
  test(`the message for ${name} gives the fix and what does not count as one`, () => {
    assert.deepEqual(messagesFor(config), [message]);
  });
}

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
