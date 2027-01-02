import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { executeCommandAsync } from "./cli.ts";
import "#scripts/use-text-rules-fixture.cjs";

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

test("the default routing escalates work-implementation and pull-request-unblocking on deterministic-failure", async (t) => {
  clearProviderEnv(t);
  const tmp = makeTempDir("automation-routing-ssot-");
  try {
    writeStages(tmp, {});
    for (const [stage, baseEffort] of [
      ["work-implementation", "high"],
      ["pull-request-unblocking", "high"],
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
