import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import test from "node:test";

test("a standards checkout without naming-lint fails the install step", () => {
  const { status, stdout } = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "install-deps.ts")],
    { encoding: "utf8", env: { ...process.env, STANDARDS_ROOT: "" } },
  );
  assert.equal(status, 1);
  assert.match(stdout, /^::error::.*naming-lint\.mjs is missing/mu);
});
