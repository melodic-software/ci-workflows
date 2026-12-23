import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { FRONTIER_CLAUDE_MODEL } from "./commands/shared.ts";

for (const stage of ["code-review", "spec-verify"]) {
  test(`${stage} keeps its default model in a repository that sets it to fast`, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "review-level-floor-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const modelOf = async (config: object) => {
      writeFileSync(
        path.join(dir, "automation.json"),
        JSON.stringify({ schemaVersion: 1, ...config }),
      );
      const { outputs } = await executeCommandAsync({
        command: "resolve-config",
        workspaceDir: dir,
        stage,
      });
      return outputs.model;
    };
    const lowered = await modelOf({
      execution: {
        stages: { [stage]: { profile: { capabilityTier: "fast" } } },
      },
    });
    assert.equal(lowered, await modelOf({}));
    assert.equal(lowered, FRONTIER_CLAUDE_MODEL);
  });
}
