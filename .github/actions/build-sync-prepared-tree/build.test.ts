import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import gitFixtures from "../../scripts/git-fixtures.cjs";
import { buildSyncPreparedTree } from "./build.ts";

test("buildSyncPreparedTree fails with a sanitized error without leaking git output", () => {
  const stdout: string[] = [];
  const rc = buildSyncPreparedTree(
    { GIT_INDEX_FILE: "/tmp/idx" },
    {
      spawn: () => ({ status: 128, stdout: "", stderr: "secret/path.txt" }),
      writeStdout: (c) => stdout.push(c),
    },
  );
  assert.equal(rc, 1);
  assert.match(stdout.join(""), /Could not find the target's git directory/u);
  assert.doesNotMatch(stdout.join(""), /secret\/path\.txt/u);
});

test("buildSyncPreparedTree stages a same-size rewrite made in the same second as the index", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prepared-tree-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "target");
  const file = path.join(target, "synced.txt");
  const env = {
    PATH: process.env.PATH,
    ...gitFixtures.NO_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: target, env });
  const wholeSecond = Math.floor(Date.now() / 1000) - 5;
  const endOfSecond = wholeSecond + 0.9999;

  fs.mkdirSync(target);
  git("init", "-q");
  git("config", "core.trustctime", "false");
  fs.writeFileSync(file, "old\n");
  fs.utimesSync(file, wholeSecond, wholeSecond);
  git("add", "synced.txt");
  git("commit", "-q", "-m", "base");
  fs.utimesSync(path.join(target, ".git", "index"), endOfSecond, endOfSecond);
  fs.writeFileSync(file, "new\n");
  fs.utimesSync(file, wholeSecond, wholeSecond);

  const outputFile = path.join(dir, "out");
  const rc = buildSyncPreparedTree(
    {
      ...env,
      GIT_INDEX_FILE: path.join(dir, "throwaway"),
      GITHUB_OUTPUT: outputFile,
    },
    { cwd: target },
  );

  assert.equal(rc, 0);
  const outputs = Object.fromEntries(
    fs
      .readFileSync(outputFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  assert.notEqual(outputs.tree, outputs["base-tree"]);
});
