"use strict";

const assert = require("node:assert/strict");
const { execFile, execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { stopInsideItself } = require("#scripts/program-wrappers.cjs");
const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");

const SINK = ".automation-context/harness-problems.jsonl";

const bwrapWorks = spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0;
const withBwrap = { skip: !bwrapWorks && !process.env.CI && "bwrap cannot run here" };

const findCommand = (name) =>
  execFileSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();

function writeFiles(directory, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  }
  return directory;
}

function makePrograms(programs) {
  const bin = makeTemporaryDirectory("programs-");
  for (const [name, commands] of Object.entries(programs)) {
    const script = `#!/bin/sh\n${stopInsideItself(name)}\n${commands}\n`;
    fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  }
  return { bin, PATH: `${bin}:${process.env.PATH}` };
}

const oneSecondTimeout = `shift 2\nexec '${findCommand("timeout")}' 1 "$@"`;

function makeCheckout(files) {
  const root = fs.realpathSync(makeTemporaryDirectory("agent-packages-"));
  const checkout = writeFiles(path.join(root, "checkout"), files);
  const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" });
  const commit = () => {
    git("add", "--all", "--force", ":!.automation-context");
    git("commit", "--quiet", "--no-verify", "--allow-empty", "--message=base");
  };
  git("init", "--quiet");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  commit();
  writeFiles(checkout, { ".automation-context/context.json": "{}" });
  return { root, checkout, git, commit };
}

async function runInstall({ root, checkout, git }, script, env) {
  const temp = path.join(root, "temp");
  fs.mkdirSync(temp);
  const { code, output } = await new Promise((resolve) => {
    execFile(
      "bash",
      [path.join(__dirname, script)],
      {
        cwd: checkout,
        env: {
          ...process.env,
          RUNNER_TEMP: temp,
          CLAUDE_CODE_OAUTH_TOKEN: "planted-token",
          ...env,
        },
      },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }),
    );
  });
  const has = (file) => fs.existsSync(path.join(checkout, file));
  const read = (file) => (has(file) ? fs.readFileSync(path.join(checkout, file), "utf8") : "");
  return {
    code,
    output,
    has,
    read,
    temp,
    problems: read(SINK),
    changed: git("status", "--porcelain", "--", ".", ":!.automation-context"),
  };
}

function assertRefused(run, reason, left = []) {
  assert.equal(run.code, 1, run.output);
  assert.match(run.problems, reason);
  assert.match(run.output, reason);
  assert.deepEqual(fs.readdirSync(run.temp), left);
  assert.equal(run.changed, "");
}

async function assertReadableByAgent(temp, folder) {
  const core = "../../../packages/automation-core/src/shared/agent-execution";
  const { sharePackages } = await import(`${core}/harnesses/claude-code/shell-isolation.ts`);
  const { makeInvocation } = await import(`${core}/harnesses.fixture.ts`);
  const shell = ["read", "shell"];
  const invocation = makeInvocation({ blockOutsideReads: true, tools: shell, allowedTools: shell });
  const { readOnlyPaths } = sharePackages(invocation, true, temp);
  const filled = path.join(temp, folder);
  assert.ok(readOnlyPaths.includes(filled), `the agent cannot read ${filled}`);
  for (const entry of fs.readdirSync(filled, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const target = fs.realpathSync(path.join(entry.parentPath, entry.name));
    const within = (parent) => target.startsWith(`${parent}/`);
    assert.ok(!within(temp) || readOnlyPaths.some(within), `the agent cannot read ${target}`);
  }
}

module.exports = {
  assertReadableByAgent,
  assertRefused,
  findCommand,
  makeCheckout,
  makePrograms,
  oneSecondTimeout,
  runInstall,
  withBwrap,
  writeFiles,
};
