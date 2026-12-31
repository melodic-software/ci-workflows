"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");

const FAKES = {
  sudo: 'exec "$@"',
  npm: "mkdir -p node_modules/playwright && touch node_modules/playwright/cli.js",
  node: `shift
printf '%s\\t%s\\t%s\\n' "$PLAYWRIGHT_BROWSERS_PATH" "$NODE_PATH" "$*" >>"$CALLS"
[[ $1 != install ]] || { mkdir -p "$PLAYWRIGHT_BROWSERS_PATH/shell" && touch "$PLAYWRIGHT_BROWSERS_PATH/shell/chrome-headless-shell"; }`,
  ldd: 'printf "%s\\n" "$LIBRARIES"',
};

function stage(libraries, env = {}) {
  const root = makeTemporaryDirectory("stage-runtimes-");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  for (const [name, body] of Object.entries(FAKES)) {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  const calls = path.join(root, "calls");
  const browsers = path.join(root, "browsers");
  const pathFile = path.join(root, "github-path");
  const base = { PATH: `${bin}:${process.env.PATH}`, CALLS: calls, LIBRARIES: libraries };
  const run = () =>
    spawnSync("bash", [path.join(__dirname, "stage-runtimes.sh")], {
      encoding: "utf8",
      env: {
        ...base,
        RUNNER_OS: "Linux",
        GITHUB_PATH: pathFile,
        PLAYWRIGHT_BROWSERS_DIR: browsers,
        INSTALL_PLAYWRIGHT: "true",
        ...env,
      },
    });
  const readCalls = () =>
    fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : [];
  return { base, browsers, pathFile, readCalls, run };
}

test("an agent that gets only PATH can run Playwright with the headless browser", () => {
  const staged = stage("libc.so.6 => /lib/libc.so.6");
  const result = staged.run();
  assert.equal(result.status, 0, result.stderr);
  const install = `${staged.browsers}\t\tinstall --only-shell chromium`;
  assert.deepEqual(staged.readCalls(), [install], "no system packages when no library is missing");

  const toolBin = fs.readFileSync(staged.pathFile, "utf8").trim();
  const agentPath = `${toolBin}:${staged.base.PATH}`;
  const agent = spawnSync("playwright", ["test", "a b"], {
    env: { PATH: agentPath, CALLS: staged.base.CALLS },
  });
  assert.equal(agent.status, 0);
  const modules = path.join(path.dirname(toolBin), "node_modules");
  assert.equal(staged.readCalls().at(-1), `${staged.browsers}\t${modules}\ttest a b`);

  assert.equal(staged.run().status, 0);
  assert.equal(staged.readCalls().length, 2, "a second start installs nothing");
});

test("missing system libraries are installed", () => {
  const staged = stage("libnss3.so => not found");
  const result = staged.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(staged.readCalls().at(-1), /\tinstall-deps chromium-headless-shell$/u);
});

test("nothing is installed when Playwright is switched off", () => {
  const staged = stage("", { INSTALL_PLAYWRIGHT: "false" });
  assert.equal(staged.run().status, 0);
  assert.deepEqual(staged.readCalls(), []);
  assert.equal(fs.existsSync(staged.pathFile), false);
});
