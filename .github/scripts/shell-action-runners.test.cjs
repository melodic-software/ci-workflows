"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const ACTIONS = path.join(__dirname, "../actions");

function writeStub(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

function runAction(script, { cwd, stubs, env = {} }) {
  const result = spawnSync("bash", [path.join(ACTIONS, script)], {
    cwd,
    encoding: "utf8",
    env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: cwd, ...env },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}

function tscProject({ local = false, lock = false, path: onPath = false }) {
  const cwd = makeTemporaryDirectory("check-tsc-");
  const stubs = path.join(cwd, "stubs");
  const tsc = "node_modules/.bin/tsc";
  fs.writeFileSync(path.join(cwd, "tsconfig.json"), "{}");
  writeStub(
    path.join(stubs, "npm"),
    `echo "npm $*"; mkdir -p node_modules/.bin; printf '#!/usr/bin/env bash\\necho "local $*"\\n' > ${tsc}; chmod +x ${tsc}`,
  );
  if (local) writeStub(path.join(cwd, tsc), 'echo "local $*"');
  if (lock) fs.writeFileSync(path.join(cwd, "package-lock.json"), "{}");
  if (onPath) writeStub(path.join(stubs, "tsc"), 'echo "path $*"');
  return runAction("check-tsc/run.sh", { cwd, stubs });
}

test("check-tsc prefers the local tsc, then a lockfile install, then PATH", () => {
  const args = "--noEmit -p tsconfig.json\n";
  const install = "npm ci --ignore-scripts --no-audit --no-fund\n";
  assert.equal(tscProject({ local: true, lock: true }).out, `local ${args}`);
  assert.equal(
    tscProject({ lock: true, path: true }).out,
    `${install}local ${args}`,
  );
  assert.equal(tscProject({ path: true }).out, `path ${args}`);
});

test("check-yaml-format passes the caller's or the discovered config to yamlfmt", () => {
  const cwd = makeTemporaryDirectory("check-yaml-format-");
  const stubs = path.join(cwd, "stubs");
  writeStub(path.join(stubs, "yamlfmt"), 'echo "yamlfmt $*"');
  fs.writeFileSync(path.join(cwd, ".yamlfmt.yml"), "");
  const run = (env) =>
    runAction("check-yaml-format/run.sh", { cwd, stubs, env }).out;
  assert.equal(
    run({ PATHS: "a.yml b" }),
    "yamlfmt -lint -conf .yamlfmt.yml a.yml b\n",
  );
  assert.equal(
    run({ PATHS: "a.yml", CONFIG_FILE: "my.yaml" }),
    "yamlfmt -lint -conf my.yaml a.yml\n",
  );
  assert.equal(run({}), "yamlfmt: no target paths found; skipping.\n");
});
