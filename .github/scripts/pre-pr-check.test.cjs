"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const SCRIPT = path.join(__dirname, "..", "..", "scripts", "pre-pr-check.sh");

function envWithoutGit(bin) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

function runWithNode({ pinned, reported, failingGitCommand }) {
  const root = makeTemporaryDirectory("pre-pr-check-node-");
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const script = path.join(repo, "scripts", "pre-pr-check.sh");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.mkdirSync(bin);
  fs.copyFileSync(SCRIPT, script);
  fs.chmodSync(script, 0o755);
  if (pinned !== undefined) {
    fs.writeFileSync(path.join(repo, ".node-version"), pinned);
  }
  fs.writeFileSync(
    path.join(bin, "node"),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${reported}; fi\nexit 0\n`,
    { mode: 0o755 },
  );
  const env = envWithoutGit(bin);
  const init = spawnSync("git", ["init", "-q", repo], { encoding: "utf8", env });
  assert.equal(init.status, 0, init.stderr);
  const commitAsTest =
    "git -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false commit --quiet --allow-empty --message=base";
  const commit = spawnSync("bash", ["-c", commitAsTest], { cwd: repo, encoding: "utf8", env });
  assert.equal(commit.status, 0, commit.stderr);
  if (failingGitCommand) {
    const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8", env });
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = "${failingGitCommand}" ]; then echo "fatal: planted failure" >&2; exit 128; fi\nexec '${realGit.stdout.trim()}' "$@"\n`,
      { mode: 0o755 },
    );
  }
  return spawnSync("bash", [script], { cwd: repo, encoding: "utf8", env });
}

test("a Node major below the .node-version floor stops the check before anything runs", () => {
  const below = runWithNode({ pinned: "30.1.2\n", reported: "v29.9.9" });
  assert.equal(below.status, 1, below.stdout);
  assert.match(
    below.stderr,
    /node v29\.9\.9 is below the Node 30\+ floor that \.node-version pins/u,
  );
  assert.match(below.stderr, /Fix: /u);
  assert.doesNotMatch(below.stderr, /skipped packages\/automation-core verify/u);

  const missing = runWithNode({ pinned: "30.1.2\n", reported: "" });
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(
    missing.stderr,
    /node \(not found\) is below the Node 30\+ floor that \.node-version pins/u,
  );
  assert.match(missing.stderr, /Fix: /u);
});

test("Node majors at or above the .node-version floor pass the guard in any pin format", () => {
  for (const [pinned, reported] of [
    ["30.1.2\n", "v30.9.1"],
    ["v30\n", "v30.9.1"],
    ["30\n", "v30.9.1"],
    [" 30.0.0 \r\n", "v30.9.1"],
    ["30.1.2\n", "v31.0.0"],
  ]) {
    const result = runWithNode({ pinned, reported });
    assert.equal(result.status, 0, `${JSON.stringify([pinned, reported])}: ${result.stderr}`);
    assert.match(result.stderr, /skipped packages\/automation-core verify/u);
  }
});

test("a git that cannot list the changed files stops the check", () => {
  for (const failingGitCommand of ["diff", "ls-files"]) {
    const result = runWithNode({ pinned: "30.1.2\n", reported: "v30.9.1", failingGitCommand });
    assert.notEqual(result.status, 0, `${failingGitCommand}: ${result.stdout}`);
    assert.match(result.stderr, /planted failure/u);
    assert.doesNotMatch(result.stderr, /skipped packages\/automation-core verify/u);
  }
});

test("a missing or unreadable .node-version fails closed with a fix", () => {
  for (const pinned of [undefined, "lts/*\n", "\n"]) {
    const result = runWithNode({ pinned, reported: "v30.9.1" });
    assert.equal(result.status, 1, `${JSON.stringify(pinned)}: ${result.stdout}`);
    assert.match(result.stderr, /\.node-version/u);
    assert.match(result.stderr, /Fix: /u);
  }
});
