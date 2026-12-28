import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { DEFAULT_STAGE_ROUTING as CORE_STAGE_ROUTING } from "#automation-core/config";

import { executeCommandAsync } from "./cli.ts";
import {
  loadWorkspaceConfig,
  DEFAULT_STAGE_ROUTING as SHARED_STAGE_ROUTING,
} from "./commands/shared.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeStages(dir: string, stages: Readonly<Record<string, object>>): void {
  writeFileSync(
    path.join(dir, "automation.json"),
    JSON.stringify({ schemaVersion: 1, execution: { stages } }),
    "utf8",
  );
}

async function resolveConfig(dir: string, stage: string, more: object = {}) {
  const { outputs } = await executeCommandAsync({
    command: "resolve-config",
    workspaceDir: dir,
    stage,
    ...more,
  });
  return outputs;
}

function clearProviderEnv(t: TestContext): void {
  const saved = process.env.AUTOMATION_PROVIDER;
  delete process.env.AUTOMATION_PROVIDER;
  t.after(() => {
    if (saved !== undefined) {
      process.env.AUTOMATION_PROVIDER = saved;
    }
  });
}

function writeTurnCaps(dir: string, caps: Readonly<Record<string, number>>): void {
  writeStages(
    dir,
    Object.fromEntries(Object.entries(caps).map(([stage, maxTurns]) => [stage, { maxTurns }])),
  );
}

for (const [files, partitions] of [
  [1, 1],
  [30, 1],
  [400, 12],
  [900, 12],
] as const) {
  test(`partition-pr-diff puts no turn cap in the shared matrix for ${files} files`, async () => {
    const tmp = makeTempDir("automation-turn-caps-");
    try {
      writeTurnCaps(tmp, {});
      const rawFile = path.join(tmp, "raw.tsv");
      const numstatFile = path.join(tmp, "numstat.tsv");
      const names = Array.from({ length: files }, (_, i) => `src/m${i}.ts`);
      const modes = `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M`;
      writeFileSync(rawFile, names.map((name) => `${modes}\0${name}\0`).join(""), "utf8");
      writeFileSync(numstatFile, names.map((name) => `1\t1\t${name}\0`).join(""), "utf8");
      const { outputs } = await executeCommandAsync({
        command: "partition-pr-diff",
        workspaceDir: tmp,
        payload: {
          rawFile,
          numstatFile,
          requireFullPatches: false,
          prNumber: 12,
          headSha: "b".repeat(40),
        },
      });
      const { partition } = JSON.parse(outputs["partition-matrix"] ?? "") as {
        readonly partition: readonly object[];
      };
      assert.equal(partition.length, partitions);
      for (const entry of partition) {
        assert.deepEqual(Object.keys(entry), ["id", "partition_id", "artifact"]);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

for (const [name, caps, code, security] of [
  ["no caps", {}, "35", "40"],
  ["a code review cap only", { "code-review": 50 }, "50", "40"],
  ["a security review cap only", { "security-review": 55 }, "35", "55"],
  ["both caps", { "code-review": 10, "security-review": 12 }, "10", "12"],
] as const) {
  test(`resolve-config gives each review stage its own turn cap with ${name} set`, async () => {
    const tmp = makeTempDir("automation-turn-caps-");
    try {
      writeTurnCaps(tmp, caps);
      const capOf = async (stage: string) => (await resolveConfig(tmp, stage))["max-turns"];
      assert.equal(await capOf("code-review"), code);
      assert.equal(await capOf("security-review"), security);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

for (const [name, prepare] of [
  ["a config file that sets no caps", (dir: string) => writeTurnCaps(dir, {})],
  ["no config file", () => {}],
] as const) {
  test(`loadWorkspaceConfig fills in each review stage's default turn cap with ${name}`, () => {
    const tmp = makeTempDir("automation-turn-caps-");
    try {
      prepare(tmp);
      const { stages } = loadWorkspaceConfig({
        workspaceDir: tmp,
        configPath: "",
        allowWorkspaceOverride: true,
      }).config.execution;
      assert.equal(stages["code-review"]?.maxTurns, 35);
      assert.equal(stages["security-review"]?.maxTurns, 40);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("loadWorkspaceConfig reads the workspace config only when workspace overrides are allowed", () => {
  const tmp = makeTempDir("automation-turn-caps-");
  try {
    writeTurnCaps(tmp, { "code-review": 40 });
    const capWith = (allowWorkspaceOverride: boolean) => {
      const { config, source } = loadWorkspaceConfig({
        workspaceDir: tmp,
        configPath: "automation.json",
        allowWorkspaceOverride,
      });
      return [source, config.execution.stages["code-review"]?.maxTurns];
    };
    assert.deepEqual(capWith(true), ["automation.json", 40]);
    assert.deepEqual(capWith(false), ["defaults", 35]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("commands ignore the workspace config when workspace overrides are off, and a batch step can turn them off but not on", async (t) => {
  clearProviderEnv(t);
  const tmp = makeTempDir("automation-turn-caps-");
  try {
    writeStages(tmp, { "code-review": { maxTurns: 40 } });
    const run = async (command: string, allowWorkspaceOverride: boolean) =>
      (
        await executeCommandAsync({
          command,
          workspaceDir: tmp,
          stage: "code-review",
          allowWorkspaceOverride,
        })
      ).outputs;
    const batchCap = async (batchAllows: boolean, stepAllows: boolean) =>
      (
        await executeCommandAsync({
          command: "batch",
          workspaceDir: tmp,
          allowWorkspaceOverride: batchAllows,
          payload: [
            {
              id: "cfg",
              command: "resolve-config",
              stage: "code-review",
              allowWorkspaceOverride: stepAllows,
            },
          ],
        })
      ).outputs["max-turns"];
    assert.equal((await run("resolve-config", true))["max-turns"], "40");
    assert.equal((await run("resolve-config", false))["max-turns"], "35");
    assert.equal(await batchCap(true, true), "40");
    assert.equal(await batchCap(true, false), "35");
    assert.equal(await batchCap(false, true), "35");
    writeStages(tmp, { "code-review": { provider: "codex" } });
    await assert.rejects(run("resolve-adapter", true), /"codex"/u);
    assert.equal((await run("resolve-adapter", false)).provider, "anthropic");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolve-config sizes default pull-request-unblocking cap at 60 while keeping telemetry-verified caps (#1477)", async (t) => {
  clearProviderEnv(t);
  const tmp = makeTempDir("automation-unblock-cap-");
  try {
    writeStages(tmp, {});
    const resolveCap = async (stage: string, allowWorkspaceOverride: boolean) =>
      (await resolveConfig(tmp, stage, { allowWorkspaceOverride }))["max-turns"];

    assert.equal(await resolveCap("pull-request-unblocking", true), "60");
    assert.equal(await resolveCap("pull-request-unblocking", false), "60");
    assert.equal(await resolveCap("work-implementation", false), "80");
    assert.equal(await resolveCap("work-triage", false), "25");
    assert.equal(await resolveCap("code-review", false), "35");
    assert.equal(await resolveCap("security-review", false), "40");
    assert.equal(await resolveCap("spec-verify", false), "35");
    assert.equal(await resolveCap("code-simplification", false), "45");
    assert.equal(await resolveCap("code-tidying", false), "35");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("DEFAULT_STAGE_ROUTING is a single SSOT and escalates work-implementation and pull-request-unblocking on deterministic-failure", async (t) => {
  clearProviderEnv(t);
  assert.equal(
    SHARED_STAGE_ROUTING,
    CORE_STAGE_ROUTING,
    "commands/shared.ts must re-export the canonical DEFAULT_STAGE_ROUTING table",
  );
  const tmp = makeTempDir("automation-routing-ssot-");
  try {
    writeStages(tmp, {});
    for (const [stage, baseEffort] of [
      ["work-implementation", "medium"],
      ["pull-request-unblocking", "medium"],
    ] as const) {
      const normal = await resolveConfig(tmp, stage);
      assert.equal(normal.effort, baseEffort, stage);
      assert.equal(normal["escalation-effort"], "xhigh", stage);
      assert.deepEqual(JSON.parse(normal["escalate-on"] ?? "[]"), ["deterministic-failure"], stage);

      const escalated = await resolveConfig(tmp, stage, {
        payload: { failureReason: "deterministic-failure" },
      });
      assert.equal(escalated.effort, "xhigh", `${stage} escalated`);
    }

    const telemetry = await resolveConfig(tmp, "telemetry-analysis");
    assert.equal(telemetry["stage-enabled"], "true");
    assert.equal(telemetry.prompt, "");

    const spec = await resolveConfig(tmp, "spec-verify");
    assert.equal(spec["stage-enabled"], "false");
    assert.equal(spec["stage-mode"], "advisory");
    assert.equal(spec.effort, "medium");
    assert.equal(spec["max-turns"], "35");
    assert.equal(
      spec.prompt,
      "packages/automation-core/src/capabilities/pull-request-review/spec-verify.md",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

for (const [name, implementation, stage, expected] of [
  ["the default config", {}, {}, ["false", "false"]],
  ["only inlineRefine.enabled", { enabled: true }, {}, ["true", "true"]],
  ["an explicit opt-out", { enabled: true }, { prePushSimplify: false }, ["true", "false"]],
  ["inlineRefine turned off", { enabled: false }, {}, ["false", "false"]],
] as const) {
  test(`resolve-config sets pre-push-simplify for ${name}`, async (t) => {
    const dir = makeTempDir("pre-push-simplify-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      path.join(dir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        implementation: { inlineRefine: implementation },
        execution: { stages: { "work-implementation": stage } },
      }),
      "utf8",
    );
    const outputs = await resolveConfig(dir, "work-implementation");
    assert.deepEqual([outputs["inline-refine-enabled"], outputs["pre-push-simplify"]], expected);
    const other = await resolveConfig(dir, "code-review");
    assert.equal(other["pre-push-simplify"], "false");
  });
}
