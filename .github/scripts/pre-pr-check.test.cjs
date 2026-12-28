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

function runWithNode({ pinned, reported }) {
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
  return spawnSync("bash", [script], { cwd: repo, encoding: "utf8", env });
}

test("a Node major other than the one .node-version pins stops the check before anything runs", () => {
  const result = runWithNode({ pinned: "30.1.2\n", reported: "v29.9.9" });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /node v29\.9\.9 is not the Node 30 that \.node-version pins/u);
  assert.match(result.stderr, /Fix: /u);
  assert.doesNotMatch(result.stderr, /skipped packages\/automation-core verify/u);
});

test("the Node major that .node-version pins passes the guard in any pin format", () => {
  for (const pinned of ["30.1.2\n", "v30\n", "30\n", " 30.0.0 \r\n"]) {
    const result = runWithNode({ pinned, reported: "v30.9.1" });
    assert.equal(result.status, 0, `${JSON.stringify(pinned)}: ${result.stderr}`);
    assert.match(result.stderr, /skipped packages\/automation-core verify/u);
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
