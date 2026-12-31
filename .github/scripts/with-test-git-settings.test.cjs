"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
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

const run = (command, ...args) =>
  spawnSync(command, args, {
    cwd: makeTemporaryDirectory("test-git-settings-"),
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: UNUSABLE, STANDARDS_DIR: __dirname },
  });

test("a test that reaches the user's Git settings cannot commit", () => {
  const { status, stderr } = run("bash", "-c", COMMIT);
  assert.equal(status, 128);
  assert.match(stderr, /failed to write commit object/u);
});

test("a test command and a shell test that sources the settings do not reach them", () => {
  const started = run("bash", RUNNER, "bash", "-c", COMMIT);
  assert.equal(started.status, 0, started.stderr);
  const sourced = run("bash", "-c", `source "$1" && ${COMMIT}`, "bash", RUNNER);
  assert.equal(sourced.status, 0, sourced.stderr);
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
