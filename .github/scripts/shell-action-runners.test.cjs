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

function readStepOutput(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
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
  assert.equal(tscProject({ lock: true, path: true }).out, `${install}local ${args}`);
  assert.equal(tscProject({ path: true }).out, `path ${args}`);
});

test("check-tsc says how to fix a type error or a missing compiler, and what does not count", () => {
  const cwd = makeTemporaryDirectory("check-tsc-");
  const stubs = path.join(cwd, "stubs");
  const env = { GITHUB_OUTPUT: path.join(cwd, "output") };
  fs.writeFileSync(path.join(cwd, "tsconfig.json"), "{}");
  fs.mkdirSync(stubs);
  const missing = runAction("check-tsc/run.sh", { cwd, stubs, env });
  assert.equal(missing.status, 1);
  assert.match(
    missing.err,
    /^::error::.* so \.\/tsconfig\.json was not .*Fix: .* \.\/package\.json .*Not a fix: /mu,
  );
  assert.equal(readStepOutput(env.GITHUB_OUTPUT), "");
  writeStub(path.join(stubs, "tsc"), 'echo "a.ts(1,2): error TS2322: wrong type"; exit 2');
  const failed = runAction("check-tsc/run.sh", { cwd, stubs, env });
  assert.equal(failed.status, 2);
  assert.match(failed.out, /a\.ts\(1,2\): error TS2322/u);
  assert.match(failed.err, /^::error::.*tsc failed on \.\/tsconfig\.json\. .*Fix: .*Not a fix: /mu);
  assert.equal(readStepOutput(env.GITHUB_OUTPUT), "judged=true\n");
});

for (const [end, stub] of [
  [134, 'echo "FATAL ERROR: heap out of memory"; kill -ABRT $$'],
  [1, 'echo "SyntaxError: Unexpected token" >&2; exit 1'],
]) {
  test(`check-tsc says that no code was judged when tsc crashes with status ${end}`, () => {
    const cwd = makeTemporaryDirectory("check-tsc-");
    const stubs = makeTemporaryDirectory("check-tsc-stubs-");
    const env = { GITHUB_OUTPUT: path.join(stubs, "output") };
    fs.writeFileSync(path.join(cwd, "tsconfig.json"), "{}");
    fs.writeFileSync(env.GITHUB_OUTPUT, "");
    writeStub(path.join(stubs, "tsc"), stub);
    const { status, err } = runAction("check-tsc/run.sh", { cwd, stubs, env });
    assert.equal(status, end);
    assert.match(
      err,
      /^::error::.*exit status \d+ .*no code was judged.*Fix: re-run .*Not a fix: /mu,
    );
    assert.doesNotMatch(err, /tsc failed on/u);
    assert.equal(readStepOutput(env.GITHUB_OUTPUT), "");
  });
}

test("check-tsc says that no code was judged when the install fails", () => {
  const cwd = makeTemporaryDirectory("check-tsc-");
  const stubs = path.join(cwd, "stubs");
  const env = { GITHUB_OUTPUT: path.join(cwd, "output") };
  fs.writeFileSync(path.join(cwd, "tsconfig.json"), "{}");
  fs.writeFileSync(path.join(cwd, "package-lock.json"), "{}");
  writeStub(path.join(stubs, "npm"), 'echo "npm error code ECONNRESET" >&2; exit 1');
  writeStub(path.join(stubs, "tsc"), 'echo "path $*"');
  const { status, out, err } = runAction("check-tsc/run.sh", { cwd, stubs, env });
  assert.equal(status, 1);
  assert.equal(out, "");
  assert.match(
    err,
    /^npm error code ECONNRESET\n::error::check-tsc: npm ci failed .*tsc did not run and no code was judged.*Fix: re-run .*package-lock\.json.*Not a fix: /u,
  );
  assert.equal(readStepOutput(env.GITHUB_OUTPUT), "");
});
