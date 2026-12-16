import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { loadWorkspaceConfig } from "./commands/shared.ts";

function withCodeReviewCap(run: (workspaceDir: string) => Promise<void>) {
  const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "trusted-config-"));
  writeFileSync(
    path.join(workspaceDir, "automation.json"),
    JSON.stringify({
      schemaVersion: 1,
      execution: { stages: { "code-review": { maxTurns: 40 } } },
    }),
    "utf8",
  );
  return run(workspaceDir).finally(() =>
    rmSync(workspaceDir, { recursive: true, force: true }),
  );
}

test("loadWorkspaceConfig reads the workspace config only when workspace overrides are allowed", async () => {
  await withCodeReviewCap(async (workspaceDir) => {
    const capWith = (allowWorkspaceOverride: boolean) => {
      const { config, source } = loadWorkspaceConfig({
        workspaceDir,
        configPath: "automation.json",
        allowWorkspaceOverride,
      });
      return [source, config.execution.stages["code-review"]?.maxTurns];
    };
    assert.deepEqual(capWith(true), ["automation.json", 40]);
    assert.deepEqual(capWith(false), ["defaults", 20]);
  });
});

test("resolve-config ignores the workspace config when workspace overrides are off", async () => {
  await withCodeReviewCap(async (workspaceDir) => {
    const capWith = async (allowWorkspaceOverride: boolean) =>
      (
        await executeCommandAsync({
          command: "resolve-config",
          workspaceDir,
          stage: "code-review",
          allowWorkspaceOverride,
        })
      ).outputs["max-turns"];
    assert.equal(await capWith(true), "40");
    assert.equal(await capWith(false), "20");
  });
});
