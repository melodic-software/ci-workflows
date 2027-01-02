"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

const FORGED = "x\n::set-output name=forged::1";

function failWith(script, env) {
  const root = makeTemporaryDirectory("ad-hoc-error-command-");
  const file = path.join(root, "file");
  fs.writeFileSync(file, "");
  const run = spawnSync(process.execPath, [path.join(__dirname, script)], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, RUNNER_TEMP: root, ...env(path.join(file, FORGED)) },
  });
  assert.equal(run.status, 1, run.stderr);
  return `${run.stdout}${run.stderr}`.split(/\r\n|\r|\n/u).filter((line) => line.startsWith("::"));
}

for (const [script, env] of [
  ["dispatch.mjs", () => ({ AD_HOC_OPERATION: FORGED })],
  ["prepare.mjs", () => ({ MODE: FORGED })],
  ["stage-repos.mjs", (unusablePath) => ({ CONTEXT_DIR: unusablePath })],
  [
    "publish.mjs",
    (unusablePath) => ({ REPORT_DIR: unusablePath, STANDARDS_DIR: process.env.STANDARDS_DIR }),
  ],
]) {
  test(`an error message of ${script} with a line break stays one log command`, () => {
    const commands = failWith(script, env);
    assert.equal(commands.length, 1, commands.join("\n"));
    assert.match(commands[0], /^::error::.*x%0A::set-output name=forged::1/u);
  });
}
