import assert from "node:assert/strict";
import test from "node:test";

import { ALLOWED_EFFECTS } from "#shared/kernel/index.ts";
import { compileAutomationSchema } from "#shared/runtime/automation-schema.fixture.ts";

import { EFFORT_ESCALATION, loadConfig, parseAutomationConfig } from "./index.ts";

const validate = compileAutomationSchema();

const VERSION_1 = { schemaVersion: 1 };
const stage = (id: string, entry: object) => ({
  ...VERSION_1,
  stages: { [id]: entry },
});
const executionStage = (entry: object) => ({
  ...VERSION_1,
  execution: { stages: { "code-review": entry } },
});
const capability = (entry: object) => ({
  ...VERSION_1,
  capabilities: { explore: entry },
});
const activity = (entry: unknown) => capability({ activities: { comment: entry } });

const ownerPaths = (...paths: readonly string[]) => ({
  ...VERSION_1,
  checks: { prContract: { ownerApprovalPaths: paths } },
});

const rejectedPaths = (config: object) => {
  const outcome = parseAutomationConfig({ raw: config });
  return outcome.ok ? [] : outcome.rejections.map(({ path }) => path);
};

const ACCEPTED: Readonly<Record<string, object>> = {
  "version 1": VERSION_1,
  "a list of tools": { ...VERSION_1, checks: { tools: ["biome"] } },
  "every effort level": {
    ...VERSION_1,
    execution: {
      stages: Object.fromEntries(
        ["triage", "research", "exploration", "code-review"].map((id, index) => [
          id,
          { effort: EFFORT_ESCALATION[index] },
        ]),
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
  "owner paths with each supported glob": ownerPaths(
    "tokens.json",
    ".github/a b/*.json",
    "Broker*.cs",
    "infra/**",
    "**/roles/**",
    ".github/CODEOWNERS*",
    ".env.example",
    "src/*",
    "**",
  ),
  "conventions configuration": {
    ...VERSION_1,
    conventions: {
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

const REJECTED: readonly (readonly [string, object, string])[] = [
  ["no version", {}, "schemaVersion"],
  ["version 2", { schemaVersion: 2 }, "schemaVersion"],
  ["version 1 as text", { schemaVersion: "1" }, "schemaVersion"],
  ["an object of tools", { ...VERSION_1, checks: { tools: { biome: true } } }, "checks.tools"],
  [
    "an unknown effort",
    executionStage({ effort: "extreme" }),
    "execution.stages.code-review.effort",
  ],
  [
    "an effort that only a run result can have",
    executionStage({ effort: "max" }),
    "execution.stages.code-review.effort",
  ],
  [
    "a stage mode that is not text",
    stage("code-review", { mode: true }),
    "stages.code-review.mode",
  ],
  [
    "a mode that spec-verify does not have",
    stage("spec-verify", { mode: "tiered" }),
    "stages.spec-verify.mode",
  ],
  [
    "the same mode under the older stage name",
    stage("specVerify", { mode: "llm" }),
    "stages.specVerify.mode",
  ],
  [
    "that mode in the execution stages",
    { ...VERSION_1, execution: { stages: { "spec-verify": { mode: "llm" } } } },
    "execution.stages.spec-verify.mode",
  ],
  [
    "that mode in the stage overrides",
    {
      ...VERSION_1,
      execution: { stageOverrides: { specVerify: { mode: "tiered" } } },
    },
    "execution.stageOverrides.specVerify.mode",
  ],
  [
    "a profile that is not an object",
    executionStage({ profile: "frontier" }),
    "execution.stages.code-review.profile",
  ],
  [
    "an unknown work type",
    executionStage({ profile: { workType: "reviewing" } }),
    "execution.stages.code-review.profile.workType",
  ],
  [
    "an unknown effect",
    capability({ allowedEffects: ["read-only", "write"] }),
    "capabilities.explore.allowedEffects[1]",
  ],
  [
    "an empty list of effects",
    capability({ allowedEffects: [] }),
    "capabilities.explore.allowedEffects",
  ],
  [
    "an effect that is listed twice",
    capability({ allowedEffects: ["comment", "comment"] }),
    "capabilities.explore.allowedEffects",
  ],
  [
    "effects as text",
    capability({ allowedEffects: "comment" }),
    "capabilities.explore.allowedEffects",
  ],
  ["a list of activities", capability({ activities: [] }), "capabilities.explore.activities"],
  ["an activity that is not an object", activity(true), "capabilities.explore.activities.comment"],
  [
    "an activity without an effect",
    activity({ enabled: true }),
    "capabilities.explore.activities.comment.effect",
  ],
  [
    "an activity switch that is not a boolean",
    activity({ enabled: "false", effect: "comment" }),
    "capabilities.explore.activities.comment.enabled",
  ],
  [
    "an investigation switch that is not a boolean",
    { ...VERSION_1, investigation: { enabled: "false" } },
    "investigation.enabled",
  ],
  [
    "an implementation that is not an object",
    { ...VERSION_1, implementation: true },
    "implementation",
  ],
  [
    "inline refinement that is not an object",
    { ...VERSION_1, implementation: { inlineRefine: true } },
    "implementation.inlineRefine",
  ],
  [
    "an inline refinement switch that is not a boolean",
    { ...VERSION_1, implementation: { inlineRefine: { enabled: "true" } } },
    "implementation.inlineRefine.enabled",
  ],
  [
    "a misspelled implementation key",
    { ...VERSION_1, implementation: { inlineRefin: { enabled: true } } },
    "implementation.inlineRefin",
  ],
  [
    "a misspelled inline refinement switch",
    { ...VERSION_1, implementation: { inlineRefine: { enable: true } } },
    "implementation.inlineRefine.enable",
  ],
  ["a conwip section", { ...VERSION_1, conwip: { highWater: 2 } }, "conwip"],
  [
    "an unknown conventions key",
    { ...VERSION_1, conventions: { bogus: true } },
    "conventions.bogus",
  ],
  [
    "an invalid conventions commentPolicy posture",
    { ...VERSION_1, conventions: { commentPolicy: { posture: "loud" } } },
    "conventions.commentPolicy.posture",
  ],
];

for (const [name, config, path] of REJECTED) {
  test(`the schema and the loader both reject ${name}`, () => {
    assert.equal(validate(config), false);
    assert.deepEqual(rejectedPaths(config), [path]);
  });
}

test("a JSON null is a broken document, not a request for the defaults", () => {
  assert.equal(validate(null), false);
  for (const input of [{ raw: null }, { jsonText: "null" }]) {
    assert.equal(parseAutomationConfig(input).ok, false);
  }
  assert.ok(parseAutomationConfig().ok);
  assert.ok(parseAutomationConfig({ sourcePath: "automation.json" }).ok);
});

const messagesFor = (config: object) => {
  const outcome = parseAutomationConfig({ raw: config });
  return outcome.ok ? [] : outcome.rejections.map(({ message }) => message);
};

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
    `Expected a non-empty list of distinct effects. Fix: use ${EFFECTS}; to permit none, replace it with "enabled": false. Not a fix: only deleting it, which permits every effect`,
  ],
  "an object of tools": [
    { ...VERSION_1, checks: { tools: { biome: true } } },
    'Expected a list of tool names, such as ["biome"]. Fix: list the tools that agent lanes install, and switch checks on or off in checks.runChecks. Not a fix: deleting the setting, because the default then applies',
  ],
  "an owner path that matches no file": [
    ownerPaths("./infra/**"),
    '"./infra/**" matches no file, so it protects nothing. Fix: for a folder, end it with "/**"; for a file without an extension, add "*" after its name. Write the path from the root of the repository, without a space at either end and without an empty, "." or ".." folder in it, and use only "*" (within a folder) and "**" (across folders). Write one entry per alternative instead of "!", "?", "{a,b}" or "[ab]". Not a fix: deleting it, because its files then no longer wait for the owner',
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

for (const path of [
  "/infra/**",
  "./infra/**",
  "../infra/**",
  "!infra/**",
  "infra/",
  "infra/?.json",
  "infra/{a,b}.json",
  "infra/[ab].json",
  "infra\\a.json",
  "infra",
  "infra/roles",
  ".github",
  "infra//a.json",
  "infra/./a.json",
  "infra/../a.json",
  "infra/..",
  "infra/**/",
  " infra/**",
  "infra/** ",
  "infra/a.json\n",
]) {
  test(`the loader rejects the owner path ${JSON.stringify(path)}, which matches no file`, () => {
    assert.deepEqual(rejectedPaths(ownerPaths("infra/**", path)), [
      "checks.prContract.ownerApprovalPaths[1]",
    ]);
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
  const profileAfter = (override: object) =>
    loadConfig({
      ...executionStage({
        profile: {
          workType: "review",
          capabilityTier: "frontier",
          workload: "nightly",
        },
      }),
      stages: { "code-review": override },
    }).execution.stages["code-review"]?.profile;
  const inherited = {
    workType: "review",
    capabilityTier: "frontier",
    workload: "nightly",
  };
  assert.deepEqual(profileAfter({ enabled: true }), inherited);
  assert.deepEqual(profileAfter({ tier: "balanced" }), {
    ...inherited,
    capabilityTier: "balanced",
  });
  assert.deepEqual(profileAfter({ profile: { workload: "hourly" } }), {
    ...inherited,
    workload: "hourly",
  });
});

test("inline refinement and the highest effort reach the resolved config", () => {
  const config = loadConfig({
    ...executionStage({ effort: "xhigh" }),
    implementation: { inlineRefine: { enabled: true } },
  });
  assert.equal(config.implementation.inlineRefine.enabled, true);
  assert.equal(config.execution.stages["code-review"]?.effort, "xhigh");
  assert.equal(loadConfig().implementation.inlineRefine.enabled, false);
});
