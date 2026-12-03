import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ConfigValidationError,
  DEFAULT_FACTORY_CONFIG,
  DEFAULT_GRANTS_BY_EFFECT,
  loadConfig,
  Rejection,
  resolveGrant,
} from "../src/config-resolver/index.mjs";

const TIER1 = JSON.stringify({
  schemaVersion: 1,
  runner: { default: "ubuntu-24.04" },
  checks: { languages: ["shell", "markdown", "yaml"] },
  stages: {
    "code-review": { enabled: true },
    "security-review": { enabled: true },
  },
});

const TIER2 = JSON.stringify({
  schemaVersion: 1,
  runner: { default: "ubuntu-24.04", privateMicroMint: "ubuntu-slim" },
  checks: {
    languages: ["shell", "javascript", "python", "markdown", "yaml"],
    affectedTestCommand: "scripts/check-affected.sh",
    ratchets: {
      maxInlineRunLines: 25,
      maxParams: 5,
      bidiUnicode: "error",
      contextBudgetsKb: { "AGENTS.md": 8, prompts: 3, spokes: 5 },
    },
  },
  stages: {
    merge: { enabled: true },
    unblock: { enabled: true },
  },
  routing: {
    defaultAdapter: "claude",
    stages: {
      work: {
        adapter: "claude",
        model: "opus",
        effort: "high",
        maxTurns: 60,
        prompt: ".github/prompts/work.md",
        prePushSimplify: true,
      },
      "custom-lane": {
        adapter: "custom-command",
        command: ["codex", "exec", "--quiet"],
      },
    },
  },
  lanes: {
    "factory-pr-pipeline": {
      enabled: true,
      allowedEffects: ["read", "mutate-branch", "merge"],
      activities: {
        merge: {
          enabled: true,
          effect: "merge",
          grant: {
            contents: "write",
            "pull-requests": "write",
            issues: "write",
            actions: "read",
          },
        },
        "read-only-forbidden": {
          enabled: true,
          effect: "mutate-issue",
        },
      },
    },
    "disabled-lane": {
      enabled: false,
      allowedEffects: ["read"],
      activities: {
        ping: { enabled: true, effect: "read" },
      },
    },
  },
  conveyor: {
    conwip: { lowWater: 10, highWater: 25, bypassLabels: ["main-red"] },
    dossier: { enabled: true, branchPrefix: "dossier/issue-" },
    postMergeSimplifyEvery: 15,
  },
  telemetry: { otel: true, stepSummary: true, sink: "jsonl-artifact" },
});

test("Tier 1 minimal config inherits org defaults cleanly", () => {
  const cfg = loadConfig({ ".factory.json": TIER1 });
  assert.equal(cfg.schemaVersion, 1);
  assert.equal(cfg.runner.default, "ubuntu-24.04");
  assert.equal(
    cfg.runner.privateMicroMint,
    DEFAULT_FACTORY_CONFIG.runner.privateMicroMint,
  );
  assert.equal(cfg.routing.defaultAdapter, "claude");
  assert.equal(cfg.stages["code-review"]?.enabled, true);
  assert.equal(cfg.stages.merge?.enabled, false);
});

test("Tier 2/3 config supports Map file tables and custom configPath", () => {
  const files = new Map([["config/factory.json", TIER2]]);
  const cfg = loadConfig(files, { configPath: "config/factory.json" });
  assert.equal(cfg.checks.affectedTestCommand, "scripts/check-affected.sh");
  assert.equal(cfg.routing.stages["custom-lane"]?.adapter, "custom-command");
  assert.deepEqual(cfg.routing.stages["custom-lane"]?.command, [
    "codex",
    "exec",
    "--quiet",
  ]);
  assert.equal(cfg.conveyor.dossier.enabled, true);
});

test("loadConfig fails closed on missing, invalid JSON, unknown keys, or bad schemaVersion", () => {
  assert.throws(() => loadConfig({}), ConfigValidationError);
  assert.throws(
    () => loadConfig({ ".factory.json": "{not json" }),
    ConfigValidationError,
  );
  assert.throws(
    () => loadConfig({ ".factory.json": JSON.stringify({ schemaVersion: 2 }) }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({ schemaVersion: 1, extra: true }),
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          conveyor: { conwip: { lowWater: 30, highWater: 10 } },
        }),
      }),
    ConfigValidationError,
  );
});

test("resolveGrant matches azure-iac grant.mjs shape and returns exact own-property scopes", () => {
  const result = resolveGrant(
    { ".factory.json": TIER2 },
    { lane: "factory-pr-pipeline", activity: "merge" },
  );
  assert.equal(result.effect, "merge");
  assert.deepEqual(result.grant, {
    contents: "write",
    "pull-requests": "write",
    issues: "write",
    actions: "read",
  });
  assert.equal(Object.hasOwn(result.grant, "contents"), true);
  assert.equal(Object.hasOwn(result.grant, "pull-requests"), true);
  assert.equal(Object.hasOwn(result.grant, "issues"), true);
});

test("resolveGrant throws Rejection with all four closed broker rejection codes", () => {
  const files = { ".factory.json": TIER2 };

  assert.throws(
    () => resolveGrant(files, { lane: "nonexistent", activity: "merge" }),
    (error) =>
      error instanceof Rejection &&
      error.name === "Rejection" &&
      error.code === "undefined-lane",
  );

  assert.throws(
    () =>
      resolveGrant(files, {
        lane: "factory-pr-pipeline",
        activity: "nonexistent",
      }),
    (error) =>
      error instanceof Rejection &&
      error.name === "Rejection" &&
      error.code === "undefined-activity",
  );

  assert.throws(
    () => resolveGrant(files, { lane: "disabled-lane", activity: "ping" }),
    (error) =>
      error instanceof Rejection &&
      error.name === "Rejection" &&
      error.code === "slot-disabled",
  );

  assert.throws(
    () =>
      resolveGrant(
        { ".factory.json": TIER1 },
        { lane: "factory-pr-pipeline", activity: "merge" },
      ),
    (error) =>
      error instanceof Rejection &&
      error.name === "Rejection" &&
      error.code === "slot-disabled",
  );

  assert.throws(
    () =>
      resolveGrant(files, {
        lane: "factory-pr-pipeline",
        activity: "read-only-forbidden",
      }),
    (error) =>
      error instanceof Rejection &&
      error.name === "Rejection" &&
      error.code === "forbidden-by-lane",
  );

  assert.throws(
    () =>
      resolveGrant(
        { ".factory.json": TIER1 },
        { lane: "factory-work", activity: "resolve-issue" },
      ),
    (error) =>
      error instanceof Rejection &&
      error.name === "Rejection" &&
      error.code === "slot-disabled",
  );

  const escalated = JSON.stringify({
    schemaVersion: 1,
    stages: { checks: { enabled: true } },
    lanes: {
      "factory-checks": {
        enabled: true,
        allowedEffects: ["read"],
        activities: {
          "run-checks": {
            enabled: true,
            effect: "read",
            grant: {
              contents: "write",
              "pull-requests": "read",
              issues: "read",
            },
          },
        },
      },
    },
  });
  assert.throws(
    () =>
      resolveGrant(
        { ".factory.json": escalated },
        { lane: "factory-checks", activity: "run-checks" },
      ),
    (error) =>
      error instanceof Rejection &&
      error.name === "Rejection" &&
      error.code === "forbidden-by-lane",
  );
});

test("DEFAULT_GRANTS_BY_EFFECT keeps contents:write + pull-requests:write exclusively on merge", () => {
  assert.deepEqual(DEFAULT_GRANTS_BY_EFFECT["mutate-branch"], {
    contents: "write",
    "pull-requests": "read",
    issues: "read",
  });
  for (const [effect, grant] of Object.entries(DEFAULT_GRANTS_BY_EFFECT)) {
    if (effect === "merge") {
      assert.equal(grant.contents, "write");
      assert.equal(grant["pull-requests"], "write");
    } else {
      assert.equal(
        grant.contents === "write" && grant["pull-requests"] === "write",
        false,
        `non-merge effect "${effect}" must not combine contents:write with pull-requests:write`,
      );
    }
  }
  const workConfig = JSON.stringify({
    schemaVersion: 1,
    stages: { work: { enabled: true } },
  });
  const resolved = resolveGrant(
    { ".factory.json": workConfig },
    { lane: "factory-work", activity: "resolve-issue" },
  );
  assert.equal(resolved.effect, "mutate-branch");
  assert.deepEqual(resolved.grant, {
    contents: "write",
    "pull-requests": "read",
    issues: "read",
  });
});
