"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const verifySync = path.join(
  __dirname,
  "..",
  "actions",
  "check-managed-files",
  "verify-sync.sh",
);

const TARGET = "melodic-software/target";
const LOCK = ".github/workflows/actions.lock";
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);

function lock({ ci = OLD, checkout = OLD, setup = "a".repeat(40) } = {}) {
  return `version: 'v0.0.3'
workflows:
    '.github/workflows/bump.yml':
        - 'actions/checkout@v7'
        - 'melodic-software/ci-workflows@main'
dependencies:
    'actions/checkout@v7':
        ref: 'v7'
        commit: 'sha1-${checkout}'
        repo_id: 7
    'actions/setup-python@${setup}':
        ref: 'v7.1.0'
        commit: 'sha1-${setup}'
        repo_id: 8
    'melodic-software/ci-workflows@main':
        ref: 'main'
        commit: 'sha1-${ci}'
        repo_id: 9
        uses:
            - 'actions/setup-python@${setup}'
`;
}

const ENGINE = `#!/usr/bin/env bash
case $1 in
  dest-paths) echo managed.txt ;;
  apply) while (($#)); do [[ $1 == --target-root ]] && echo v2 >"$2/managed.txt"; shift; done ;;
esac
`;

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function verify(
  t,
  { before = lock(), after, mainMovesLock = false, node = null },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "managed-files-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [standards, target] = ["standards", "target"].map((name) =>
    path.join(dir, name),
  );
  const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const write = (root, file, text) => {
    const full = path.join(root, file);
    if (text === null) return fs.rmSync(full, { force: true });
    fs.mkdirSync(path.dirname(full), { recursive: true });
    return fs.writeFileSync(full, text);
  };
  const commit = (cwd, message) => {
    git(cwd, "add", "--all");
    git(cwd, "commit", "--quiet", "--allow-empty", "--message", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  for (const root of [standards, target]) {
    fs.mkdirSync(root);
    git(root, "init", "--quiet", "--initial-branch=main");
  }
  write(standards, "distribution/sync-manifest.mjs", "// engine marker\n");
  write(standards, "distribution/sync-manifest.sh", ENGINE);
  commit(standards, "standards");

  write(target, "managed.txt", "v1\n");
  write(target, LOCK, before);
  let base = commit(target, "base");
  git(target, "switch", "--quiet", "--create", "chore/standards-sync");
  write(target, "managed.txt", "v2\n");
  write(target, LOCK, after);
  const head = commit(target, "sync");
  if (mainMovesLock) {
    git(target, "switch", "--quiet", "main");
    write(target, LOCK, lock({ checkout: NEW }));
    base = commit(target, "a lock change landed on main");
  }
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  if (node) fs.writeFileSync(path.join(bin, "node"), node, { mode: 0o755 });
  return spawnSync("bash", [verifySync], {
    cwd: target,
    encoding: "utf8",
    env: {
      ...env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      REPOSITORY: TARGET,
      BASE_REF: base,
      HEAD_REF: head,
      STANDARDS_ROOT: standards,
    },
  });
}

function assertRejected(result, problem) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(
    result.stderr.split("\n").includes(`::error::  - ${LOCK}: ${problem}`),
    result.stderr,
  );
}

test("a sync PR that advances only the ci-workflows lock passes", (t) => {
  for (const after of [
    lock({ ci: NEW }),
    lock({ ci: NEW, setup: "b".repeat(40) }),
  ]) {
    const result = verify(t, { after });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("the lock is compared with the merge base, not a main that moved on", (t) => {
  const result = verify(t, { after: lock({ ci: NEW }), mainMovesLock: true });
  assert.equal(result.status, 0, result.stderr);
});

test("a sync PR that moves a third-party tag in the lock fails, named", (t) => {
  assertRejected(
    verify(t, { after: lock({ ci: NEW, checkout: NEW }) }),
    `actions/checkout@v7: sha1-${OLD} -> sha1-${NEW}`,
  );
});

test("a sync PR that adds, deletes or breaks the lock fails", (t) => {
  assertRejected(
    verify(t, { before: null, after: lock() }),
    `not a managed destination for ${TARGET}`,
  );
  assertRejected(verify(t, { after: null }), "deleted; sync never deletes");
  const broken = verify(t, { after: "dependencies: [\n" });
  assert.equal(broken.status, 1, broken.stderr);
  assert.match(broken.stderr, /the locks could not be compared/u);
});

test("a comparison that dies without a word fails", (t) => {
  assertRejected(
    verify(t, { after: lock({ ci: NEW }), node: "#!/bin/sh\nexit 137\n" }),
    "could not be compared with the merge base",
  );
});
