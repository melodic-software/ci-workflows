import assert from "node:assert/strict";
import test from "node:test";

import {
  activity,
  capability,
  executionStage,
  rejectedPaths,
  stage,
  VERSION_1,
  validate,
} from "#shared/runtime/schema-agreement.fixture.ts";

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
    "a timeout above 75 minutes",
    executionStage({ timeoutMinutes: 76 }),
    "execution.stages.code-review.timeoutMinutes",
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
    { ...VERSION_1, execution: { stageOverrides: { specVerify: { mode: "tiered" } } } },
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
    "an unknown investigation activity",
    { ...VERSION_1, investigation: { activities: ["exploring"] } },
    "investigation.activities[0]",
  ],
  [
    "an unknown investigation source",
    { ...VERSION_1, investigation: { sources: ["code"] } },
    "investigation.sources[0]",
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
  [
    "execution stages that are not an object",
    { ...VERSION_1, execution: { stages: ["code-review"] } },
    "execution.stages",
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
  [
    "allowedPrefetchHosts on a capability other than ad-hoc-agent",
    capability({ allowedPrefetchHosts: ["threejs.org"] }),
    "capabilities.explore.allowedPrefetchHosts",
  ],
  [
    "an uppercase host in allowedPrefetchHosts",
    { ...VERSION_1, capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["ThreeJS.org"] } } },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[0]",
  ],
  [
    "a wildcard host in allowedPrefetchHosts",
    { ...VERSION_1, capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["*.example.com"] } } },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[0]",
  ],
  [
    "an IPv4 literal in allowedPrefetchHosts",
    {
      ...VERSION_1,
      capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["169.254.169.254"] } },
    },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[0]",
  ],
  [
    "an IPv6 literal in allowedPrefetchHosts",
    { ...VERSION_1, capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["[::1]"] } } },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[0]",
  ],
  [
    "a scheme, port, or path in allowedPrefetchHosts",
    {
      ...VERSION_1,
      capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["https://threejs.org:443/docs"] } },
    },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[0]",
  ],
  [
    "localhost in allowedPrefetchHosts",
    { ...VERSION_1, capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["localhost"] } } },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[0]",
  ],
  [
    "an internal suffix in allowedPrefetchHosts",
    {
      ...VERSION_1,
      capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["metadata.google.internal"] } },
    },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[0]",
  ],
  [
    "a home.arpa host in allowedPrefetchHosts",
    { ...VERSION_1, capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["box.home.arpa"] } } },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[0]",
  ],
  [
    "raw.githubusercontent.com in allowedPrefetchHosts",
    {
      ...VERSION_1,
      capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["raw.githubusercontent.com"] } },
    },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[0]",
  ],
  [
    "duplicate hosts in allowedPrefetchHosts",
    {
      ...VERSION_1,
      capabilities: { "ad-hoc-agent": { allowedPrefetchHosts: ["threejs.org", "threejs.org"] } },
    },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts[1]",
  ],
  [
    "more than 20 hosts in allowedPrefetchHosts",
    {
      ...VERSION_1,
      capabilities: {
        "ad-hoc-agent": {
          allowedPrefetchHosts: Array.from({ length: 21 }, (_, i) => `host${i}.example.com`),
        },
      },
    },
    "capabilities.ad-hoc-agent.allowedPrefetchHosts",
  ],
  [
    "non-boolean allowVerifyShell on ad-hoc-agent",
    { ...VERSION_1, capabilities: { "ad-hoc-agent": { allowVerifyShell: "false" } } },
    "capabilities.ad-hoc-agent.allowVerifyShell",
  ],
  [
    "allowVerifyShell on a capability other than ad-hoc-agent",
    { ...VERSION_1, capabilities: { "run-checks": { allowVerifyShell: false } } },
    "capabilities.run-checks.allowVerifyShell",
  ],
  [
    "a bash -c shell payload in setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: "bash -c id" } },
    "setup.preSandboxCommand",
  ],
  [
    "a node -e eval payload in setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: "node -e 1" } },
    "setup.preSandboxCommand",
  ],
  [
    "a shell command chain in setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: "bash public-parts && id" } },
    "setup.preSandboxCommand",
  ],
  [
    "a semicolon command separator in setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: "bash public-parts; id" } },
    "setup.preSandboxCommand",
  ],
  [
    "a path traversal in setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: "bash ../outside.sh" } },
    "setup.preSandboxCommand",
  ],
  [
    "an absolute path in setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: "bash /etc/passwd" } },
    "setup.preSandboxCommand",
  ],
  [
    "a dot-prefixed hidden path in setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: "bash .git/hooks/pre-commit" } },
    "setup.preSandboxCommand",
  ],
  [
    "an unallowlisted binary in setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: "curl https://example.com" } },
    "setup.preSandboxCommand",
  ],
  [
    "a newline in setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: "bash public-parts\nid" } },
    "setup.preSandboxCommand",
  ],
  [
    "an over-length setup.preSandboxCommand",
    { ...VERSION_1, setup: { preSandboxCommand: `bash ${"a".repeat(200)}` } },
    "setup.preSandboxCommand",
  ],
  [
    "a non-boolean setup.installPlaywright",
    { ...VERSION_1, setup: { installPlaywright: "true" } },
    "setup.installPlaywright",
  ],
  ["an unknown setup key", { ...VERSION_1, setup: { unknownKey: true } }, "setup.unknownKey"],
];

for (const [name, config, path] of REJECTED) {
  test(`the schema and the loader both reject ${name}`, () => {
    assert.equal(validate(config), false);
    assert.deepEqual(rejectedPaths(config), [path]);
  });
}
