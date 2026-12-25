"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const home = makeTemporaryDirectory("empty-home-");
const wrappers = makeTemporaryDirectory("npm-wrapper-");
const shims = makeTemporaryDirectory("npm-shim-");
const shim = path.join(shims, "npm");
process.env.PATH = `${shims}:${process.env.PATH}`;
const { REAL_NPM, stopInsideItself } = require("./program-wrappers.cjs");

const writeProgram = (file, commands) =>
  fs.writeFileSync(file, `#!/bin/sh\n${commands}\n`, { mode: 0o755 });

function runWrapper(npm, shimCommand) {
  const calls = path.join(makeTemporaryDirectory("npm-shim-calls-"), "calls");
  fs.writeFileSync(calls, "");
  writeProgram(
    shim,
    `echo call >>'${calls}'\n[ "$(wc -l <'${calls}')" -lt 4 ] || exit 9\n${shimCommand}`,
  );
  writeProgram(path.join(wrappers, "npm"), `${stopInsideItself("npm")}\n${npm} "$@"`);
  const run = spawnSync("npm", ["--version"], {
    encoding: "utf8",
    env: { HOME: home, PATH: `${wrappers}:${process.env.PATH}` },
  });
  return { ...run, shimCalls: fs.readFileSync(calls, "utf8").split("\n").length - 1 };
}

test("a wrapper calls the real npm when npm is a shim and HOME is empty", () => {
  const run = runWrapper(REAL_NPM, 'exec npm "$@"');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^\d+\.\d+\.\d+/u);
  assert.equal(run.shimCalls, 0);
});

for (const [environment, shimCommand] of [
  ["keeps the environment", 'exec npm "$@"'],
  ["clears the environment except PATH", 'exec env -i PATH="$PATH" npm "$@"'],
]) {
  test(`a wrapper stops inside itself when it calls a shim that ${environment}`, () => {
    const run = runWrapper(`'${shim}'`, shimCommand);
    assert.equal(run.status, 70, run.stderr);
    assert.match(run.stderr, /^The npm wrapper was called from within itself\. Fix: /u);
    assert.equal(run.shimCalls, 1);
  });
}
