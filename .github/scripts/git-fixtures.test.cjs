"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const process = require("node:process");
const { test } = require("node:test");

const { commitFiles, git } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

test("a commit of a test starts no maintenance that outlives it", (t) => {
  const root = makeTemporaryDirectory("git-fixtures-");
  const trace = path.join(root, "trace");
  t.after(() => delete process.env.GIT_TRACE);
  process.env.GIT_TRACE = trace;
  const repository = path.join(root, "repository");
  fs.mkdirSync(repository);
  git(repository, "init", "--quiet");
  commitFiles(repository, { "a.txt": "a\n" });
  const commands = fs.readFileSync(trace, "utf8");
  assert.match(commands, /built-in: git commit/u);
  assert.doesNotMatch(commands, /\bmaintenance run\b/u);
});
