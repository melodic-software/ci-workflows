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

test("check-tsc fails on a planted type error with the real tsc and passes once it is corrected", () => {
  const cwd = makeTemporaryDirectory("check-tsc-");
  const stubs = makeTemporaryDirectory("check-tsc-stubs-");
  const tsc = path.join(__dirname, "../../node_modules/typescript/bin/tsc");
  writeStub(path.join(stubs, "tsc"), `exec "${process.execPath}" "${tsc}" "$@"`);
  fs.writeFileSync(path.join(cwd, "tsconfig.json"), '{ "files": ["a.ts"] }');
  const check = (value) => {
    fs.writeFileSync(path.join(cwd, "a.ts"), `export const count: number = ${value};\n`);
    return runAction("check-tsc/run.sh", { cwd, stubs });
  };
  const planted = check('"one"');
  assert.notEqual(planted.status, 0);
  assert.match(planted.out, /^a\.ts\(1,14\): error TS2322: /mu);
  const corrected = check("1");
  assert.equal(corrected.status, 0, `${corrected.out}${corrected.err}`);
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

test("check-tsc reports a type error that quotes the text of a missing compiler", () => {
  const cwd = makeTemporaryDirectory("check-tsc-");
  const stubs = path.join(cwd, "stubs");
  const env = { GITHUB_OUTPUT: path.join(cwd, "output") };
  writeStub(
    path.join(cwd, "node_modules/.bin/tsc"),
    `echo "a.ts(1,7): error TS2322: Type 'Unable to resolve @typescript/typescript-linux-x64. Either' is not assignable."; exit 2`,
  );
  fs.writeFileSync(path.join(cwd, "tsconfig.json"), "{}");
  const result = runAction("check-tsc/run.sh", { cwd, stubs, env });
  assert.equal(result.status, 2);
  assert.match(result.err, /^::error::check-tsc: tsc failed on /mu);
  assert.doesNotMatch(result.err, /no code was judged/u);
  assert.equal(readStepOutput(env.GITHUB_OUTPUT), "judged=true\n");
});

for (const { name, failures, isInstalled, installs, status } of [
  { name: "installs once more", failures: 1, installs: 2, status: 0 },
  { name: "names the package after two installs", failures: 2, installs: 2, status: 1 },
  {
    name: "leaves an existing install alone",
    failures: 1,
    isInstalled: true,
    installs: 0,
    status: 1,
  },
]) {
  test(`check-tsc ${name} when npm leaves out the compiler without an error`, () => {
    const cwd = makeTemporaryDirectory("check-tsc-");
    const stubs = path.join(cwd, "stubs");
    const env = { GITHUB_OUTPUT: path.join(cwd, "output") };
    const tsc = path.join(cwd, "node_modules/.bin/tsc");
    const crash =
      "Error: Unable to resolve @typescript/typescript-linux-x64. Either your platform is unsupported, or you are missing the package on disk.";
    writeStub(path.join(stubs, "broken-tsc"), `echo "${crash}" >&2; exit 1`);
    writeStub(path.join(stubs, "working-tsc"), "exit 0");
    writeStub(
      path.join(stubs, "npm"),
      `echo install >>installs
      mkdir -p node_modules/.bin
      if (($(wc -l <installs) > ${failures})); then cp stubs/working-tsc "${tsc}"; else cp stubs/broken-tsc "${tsc}"; fi`,
    );
    if (isInstalled) writeStub(tsc, `echo "${crash}" >&2; exit 1`);
    fs.writeFileSync(path.join(cwd, "installs"), "");
    fs.writeFileSync(path.join(cwd, "tsconfig.json"), "{}");
    fs.writeFileSync(path.join(cwd, "package-lock.json"), "{}");
    const result = runAction("check-tsc/run.sh", { cwd, stubs, env });
    assert.equal(result.status, status, result.err);
    assert.equal(readStepOutput(path.join(cwd, "installs")), "install\n".repeat(installs));
    assert.equal(readStepOutput(env.GITHUB_OUTPUT), status === 0 ? "judged=true\n" : "");
    if (status === 0) return;
    assert.match(
      result.err,
      /^::error::check-tsc: .* lacks @typescript\/typescript-linux-x64, .*no code was judged.*Fix: re-run .*Not a fix: /mu,
    );
    assert.doesNotMatch(result.err, /named no error in the code/u);
  });
}
