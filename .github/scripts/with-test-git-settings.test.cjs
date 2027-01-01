"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { NO_GIT_CONFIG } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const RUNNER = path.join(__dirname, "with-test-git-settings.sh");
const UNUSABLE = path.join(makeTemporaryDirectory("unusable-git-settings-"), "gitconfig");
execFileSync("bash", [path.join(__dirname, "write-unusable-git-settings.sh"), UNUSABLE]);
const COMMIT = [
  "git init --quiet .",
  "git -c user.name=test -c user.email=test@example.com commit --quiet --allow-empty --message=x",
].join(" && ");

const runWith = (env, command, ...args) =>
  spawnSync(command, args, {
    cwd: makeTemporaryDirectory("test-git-settings-"),
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: UNUSABLE,
      GITHUB_ACTIONS: "",
      STANDARDS_DIR: __dirname,
      ...env,
    },
  });
const run = (command, ...args) => runWith({}, command, ...args);

test("a test that reaches the user's Git settings cannot commit or tag", () => {
  const { status, stderr } = run("bash", "-c", COMMIT);
  assert.equal(status, 128);
  assert.match(stderr, /failed to write commit object/u);
  const unsigned = COMMIT.replace("commit ", "-c commit.gpgsign=false commit ");
  const identity = "-c user.name=test -c user.email=test@example.com";
  const tagged = run("bash", "-c", `${unsigned} && git ${identity} tag --message=x v1`);
  assert.equal(tagged.status, 128);
  assert.match(tagged.stderr, /unable to sign the tag/u);
});

test("a test command and a shell test that sources the settings do not reach them", () => {
  const started = run("bash", RUNNER, "bash", "-c", COMMIT);
  assert.equal(started.status, 0, started.stderr);
  const sourced = run("bash", "-c", `source "$1" && ${COMMIT} && echo done`, "bash", RUNNER);
  assert.equal(sourced.status, 0, sourced.stderr);
  assert.equal(sourced.stdout, "done\n");
});

test("a failing test command keeps its exit code", () => {
  assert.equal(run("bash", RUNNER, "bash", "-c", "exit 7").status, 7);
});

test("shell and JavaScript tests get the same settings", () => {
  const script =
    "console.log(JSON.stringify([process.env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_NOSYSTEM]))";
  const settings = path.join(__dirname, "use-test-git-settings.mjs");
  for (const command of [
    ["bash", RUNNER, process.execPath, "-e", script],
    [process.execPath, "--import", settings, "-e", script],
  ]) {
    const { stdout, stderr } = run(...command);
    assert.equal(stderr, "");
    const [GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM] = JSON.parse(stdout);
    assert.deepEqual({ GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM }, NO_GIT_CONFIG);
  }
});

test("tests do not see the standards checkout of the caller, where no test may download to", () => {
  const settings = path.join(__dirname, "use-test-git-settings.mjs");
  for (const command of [
    ["bash", RUNNER, "printenv", "STANDARDS_DIR"],
    ["bash", "-c", 'source "$1" && printenv STANDARDS_DIR', "bash", RUNNER],
    [process.execPath, "--import", settings, "-p", "process.env.STANDARDS_DIR ?? ''"],
  ]) {
    const { stdout, stderr } = run(...command);
    assert.equal(stderr, "");
    assert.equal(stdout.trim(), "", command.join(" "));
  }
});

test("JavaScript tests see GitHub Actions only together with its temporary folder", () => {
  const settings = path.join(__dirname, "use-test-git-settings.mjs");
  for (const [temporary, seen] of [
    ["", ""],
    [__dirname, "true"],
  ]) {
    const { stdout, stderr } = runWith(
      { GITHUB_ACTIONS: "true", RUNNER_TEMP: temporary },
      process.execPath,
      ...["--import", settings, "-p", "process.env.GITHUB_ACTIONS ?? ''"],
    );
    assert.equal(stderr, "");
    assert.equal(stdout.trim(), seen);
  }
});

test("tests cannot write to the summary, outputs, variables and path of the run", () => {
  const settings = path.join(__dirname, "use-test-git-settings.mjs");
  const directory = makeTemporaryDirectory("files-of-the-run-");
  const names = ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY"];
  const files = Object.fromEntries(names.map((name) => [name, path.join(directory, name)]));
  const shell = names.map((name) => `echo planted >>"$${name}"`).join(" && ");
  const script = `for (const name of ${JSON.stringify(names)}) fs.appendFileSync(process.env[name], "planted")`;
  const written = (...command) => {
    for (const file of Object.values(files)) fs.writeFileSync(file, "");
    const { status, stderr } = runWith(files, ...command);
    assert.equal(status, 0, stderr);
    return names.filter((name) => fs.statSync(files[name]).size > 0);
  };
  assert.deepEqual(written("bash", "-c", shell), names);
  for (const command of [
    ["bash", RUNNER, "bash", "-c", shell],
    ["bash", "-c", `source "$1" && ${shell}`, "bash", RUNNER],
    [process.execPath, "--import", settings, "-e", script],
  ]) {
    assert.deepEqual(written(...command), [], command.join(" "));
  }
});

test("the output of a test command cannot start a workflow command, and its failure stays", () => {
  const { status, stdout, stderr } = runWith(
    { GITHUB_ACTIONS: "true" },
    "bash",
    ...[RUNNER, "bash", "-c", "echo ::error::out; printf ::error::err >&2; exit 7"],
  );
  assert.equal(status, 7);
  assert.equal(stderr, "");
  assert.match(
    stdout,
    /^::stop-commands::(?<token>[\da-f]{32})\n::error::out\n::error::err\n::\k<token>::\n$/u,
  );
});
