import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { loadWorkspaceConfig } from "./commands/shared.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTurnCaps(
  dir: string,
  caps: Readonly<Record<string, number>>,
): void {
  const stages = Object.fromEntries(
    Object.entries(caps).map(([stage, maxTurns]) => [stage, { maxTurns }]),
  );
  writeFileSync(
    path.join(dir, "automation.json"),
    JSON.stringify({ schemaVersion: 1, execution: { stages } }),
    "utf8",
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
      writeFileSync(
        rawFile,
        names.map((name) => `${modes}\0${name}\0`).join(""),
        "utf8",
      );
      writeFileSync(
        numstatFile,
        names.map((name) => `1\t1\t${name}\0`).join(""),
        "utf8",
      );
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
        assert.deepEqual(Object.keys(entry), [
          "id",
          "partition_id",
          "artifact",
        ]);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

for (const [name, caps, code, security] of [
  ["no caps", {}, "20", "25"],
  ["a code review cap only", { "code-review": 40 }, "40", "25"],
  ["a security review cap only", { "security-review": 40 }, "20", "40"],
  ["both caps", { "code-review": 10, "security-review": 12 }, "10", "12"],
] as const) {
  test(`resolve-config gives each review stage its own turn cap with ${name} set`, async () => {
    const tmp = makeTempDir("automation-turn-caps-");
    try {
      writeTurnCaps(tmp, caps);
      const capOf = async (stage: string) =>
        (
          await executeCommandAsync({
            command: "resolve-config",
            workspaceDir: tmp,
            stage,
          })
        ).outputs["max-turns"];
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
      assert.equal(stages["code-review"]?.maxTurns, 20);
      assert.equal(stages["security-review"]?.maxTurns, 25);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
