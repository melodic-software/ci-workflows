import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommand } from "./cli.mjs";

test("resolve-config reports spec-verify stage-mode from routing, and empty (blocking) when unset", () => {
  for (const [routing, expected] of [
    [{ "spec-verify": { mode: "advisory" } }, "advisory"],
    [{ "spec-verify": { mode: "enforcing" } }, "enforcing"],
    [{}, ""],
  ]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "run-factory-core-"));
    try {
      writeFileSync(
        path.join(dir, ".factory.json"),
        JSON.stringify({ schemaVersion: 1, routing: { stages: routing } }),
      );
      const resolved = executeCommand({
        command: "resolve-config",
        workspaceDir: dir,
        stage: "spec-verify",
      });
      assert.equal(resolved.outputs["stage-mode"], expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
