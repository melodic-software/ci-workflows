"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");

const FAKES = {
  sudo: 'exec "$@"',
  npm: `eval "$NPM_FAULT"
mkdir -p node_modules/.bin && touch node_modules/.bin/playwright`,
  node: `shift
printf '%s\\t%s\\t%s\\n' "$PLAYWRIGHT_BROWSERS_PATH" "$NODE_PATH" "$*" >>"$CALLS"
[[ $1 != install ]] || { mkdir -p "$PLAYWRIGHT_BROWSERS_PATH/shell" && touch "$PLAYWRIGHT_BROWSERS_PATH/shell/$BROWSER"; }`,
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
  const envFile = path.join(root, "github-env");
  const base = {
    PATH: `${bin}:${process.env.PATH}`,
    CALLS: calls,
    LIBRARIES: libraries,
    BROWSER: "chrome-headless-shell",
  };
  const run = (extra = {}) =>
    spawnSync("bash", [path.join(__dirname, "stage-runtimes.sh")], {
      encoding: "utf8",
      env: {
        ...base,
        RUNNER_OS: "Linux",
        GITHUB_PATH: pathFile,
        GITHUB_ENV: envFile,
        PLAYWRIGHT_BROWSERS_DIR: browsers,
        INSTALL_PLAYWRIGHT: "true",
        ...env,
        ...extra,
      },
    });
  const readCalls = () =>
    fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : [];
  return { base, bin, browsers, envFile, pathFile, readCalls, run };
}

test("an agent that gets only PATH can run Playwright with the headless browser", () => {
  const staged = stage("libc.so.6 => /lib/libc.so.6");
  const result = staged.run();
  assert.equal(result.status, 0, result.stderr);
  const install = `${staged.browsers}\t\tinstall --only-shell chromium`;
  assert.deepEqual(staged.readCalls(), [install], "no system packages when no library is missing");

  assert.equal(
    fs.readFileSync(staged.envFile, "utf8"),
    `PLAYWRIGHT_BROWSERS_PATH=${staged.browsers}\n`,
  );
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

test("an agent that gets only PATH can run playwright-cli with the headless browser", () => {
  const staged = stage("libc.so.6 => /lib/libc.so.6");
  assert.equal(staged.run().status, 0);
  fs.writeFileSync(
    path.join(staged.bin, "node"),
    `#!/usr/bin/env bash
cat "$PLAYWRIGHT_MCP_CONFIG"
shift
printf '%s\\n' "$PLAYWRIGHT_BROWSERS_PATH" "$@"`,
  );
  const toolBin = fs.readFileSync(staged.pathFile, "utf8").trim();
  const agent = spawnSync("playwright-cli", ["open", "a b"], {
    encoding: "utf8",
    env: { PATH: `${toolBin}:${staged.base.PATH}` },
  });
  assert.equal(agent.status, 0, agent.stderr);
  const [config, ...call] = agent.stdout.trim().split("\n");
  assert.deepEqual(JSON.parse(config), { browser: { browserName: "chromium" } });
  assert.deepEqual(call, [staged.browsers, "cli", "open", "a b"]);
});

test("missing system libraries are installed", () => {
  const staged = stage("libnss3.so => not found");
  const result = staged.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(staged.readCalls().at(-1), /\tinstall-deps chromium-headless-shell$/u);
});

test("system libraries are installed when the browser file has another name", () => {
  const staged = stage("", { BROWSER: "headless_shell" });
  const result = staged.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(staged.readCalls().at(-1), /\tinstall-deps chromium-headless-shell$/u);
});

for (const [fault, env] of [
  ["fails", { NPM_FAULT: "exit 1" }],
  ["hangs", { NPM_FAULT: "exec sleep 30", PLAYWRIGHT_TIME_LIMIT: "1" }],
]) {
  test(`the run goes on without a browser when the download ${fault}`, () => {
    const staged = stage("", env);
    const result = staged.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /::warning::Playwright was not installed/u);
    assert.equal(fs.existsSync(staged.pathFile), false);
    assert.equal(fs.existsSync(staged.envFile), false);
  });
}

test("a find that cannot search for the browser is not taken for a missing browser", () => {
  const staged = stage("");
  fs.writeFileSync(path.join(staged.bin, "find"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const result = staged.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /::error::setup-agent-runner: find could not search/u);
  assert.match(result.stderr, /::warning::Playwright was not installed/u);
  assert.equal(staged.readCalls().length, 1, "no system packages are installed");
  assert.equal(fs.existsSync(staged.pathFile), false);
});

test("a failed download of PowerShell stops the run", () => {
  const staged = stage("", { INSTALL_PWSH: "true" });
  for (const tool of ["bash", "dirname", "mktemp", "rm", "uname"]) {
    const { stdout } = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" });
    fs.symlinkSync(stdout.trim(), path.join(staged.bin, tool));
  }
  fs.writeFileSync(path.join(staged.bin, "curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
  const result = staged.run({ PATH: staged.bin });
  assert.equal(result.status, 22, result.stderr);
  assert.deepEqual(staged.readCalls(), []);
});

test("nothing is installed when Playwright is switched off", () => {
  const staged = stage("", { INSTALL_PLAYWRIGHT: "false" });
  assert.equal(staged.run().status, 0);
  assert.deepEqual(staged.readCalls(), []);
  assert.equal(fs.existsSync(staged.pathFile), false);
});
