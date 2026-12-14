"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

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

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

function commit(cwd, message) {
  git(cwd, "add", "--all");
  git(cwd, "commit", "--quiet", "--allow-empty", "--message", message);
  return git(cwd, "rev-parse", "HEAD");
}

const ciWorkflows = makeTemporaryDirectory("managed-files-ci-workflows-");
git(ciWorkflows, "init", "--quiet", "--initial-branch=main");
const CI_OLD = commit(ciWorkflows, "old main");
const CI_NEW = commit(ciWorkflows, "new main");
git(ciWorkflows, "switch", "--quiet", "--detach");
const CI_UNMERGED = commit(ciWorkflows, "never merged");
git(ciWorkflows, "branch", "pull-request");

function lock({
  ci = CI_OLD,
  checkout = OLD,
  setup = "a".repeat(40),
  repoId = "7",
} = {}) {
  return `version: 'v0.0.3'
workflows:
    '.github/workflows/bump.yml':
        - 'actions/checkout@v7'
        - 'melodic-software/ci-workflows@main'
dependencies:
    'actions/checkout@v7':
        ref: 'v7'
        commit: 'sha1-${checkout}'
        repo_id: ${repoId}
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

function verify({
  before = lock(),
  after,
  mainMovesLock = false,
  stubs = {},
  upstream = ciWorkflows,
}) {
  const dir = makeTemporaryDirectory("managed-files-lock-");
  const [standards, target] = ["standards", "target"].map((name) =>
    path.join(dir, name),
  );
  const write = (root, file, text) => {
    const full = path.join(root, file);
    if (text === null) return fs.rmSync(full, { force: true });
    fs.mkdirSync(path.dirname(full), { recursive: true });
    return fs.writeFileSync(full, text);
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
  for (const [name, script] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  }
  return spawnSync("bash", [verifySync], {
    cwd: target,
    encoding: "utf8",
    env: {
      ...env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${upstream}.insteadOf`,
      GIT_CONFIG_VALUE_0:
        "https://github.com/melodic-software/ci-workflows.git",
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

test("a sync PR that advances only the ci-workflows lock passes", () => {
  for (const after of [
    lock({ ci: CI_NEW }),
    lock({ ci: CI_NEW, setup: "b".repeat(40) }),
  ]) {
    const result = verify({ after });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("the lock is compared with the merge base, not a main that moved on", () => {
  const result = verify({ after: lock({ ci: CI_NEW }), mainMovesLock: true });
  assert.equal(result.status, 0, result.stderr);
});

test("a sync PR that moves a third-party tag in the lock fails, named", () => {
  assertRejected(
    verify({ after: lock({ ci: CI_NEW, checkout: NEW }) }),
    `actions/checkout@v7: sha1-${OLD} -> sha1-${NEW}`,
  );
});

test("a sync PR that locks ci-workflows to anything but a later commit on its main fails, named", () => {
  for (const [from, to] of [
    [CI_OLD, CI_UNMERGED],
    [CI_OLD, NEW],
    [CI_NEW, CI_OLD],
  ]) {
    assertRejected(
      verify({ before: lock({ ci: from }), after: lock({ ci: to }) }),
      `melodic-software/ci-workflows@main: sha1-${from} -> sha1-${to} is not an advance on main`,
    );
  }
});

test("a ci-workflows main that cannot be fetched fails the check", () => {
  const result = verify({
    after: lock({ ci: CI_NEW }),
    upstream: path.join(ciWorkflows, "absent"),
    stubs: { sleep: "#!/bin/sh\n" },
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(
    result.stderr,
    /::error::.*git fetch of ci-workflows main failed/u,
  );
});

test("a sync PR that hides another lock change from this reader fails", () => {
  const shown = lock({ ci: CI_NEW });
  const hidden = lock({ ci: CI_NEW, checkout: NEW }).replaceAll("\n", "\r");
  for (const [line, after] of [
    [1, `# note\r${hidden}---\r\n${shown}`],
    [10, lock({ ci: CI_NEW, repoId: "07" })],
  ]) {
    assertRejected(
      verify({ after }),
      `the locks could not be compared: lock.head line ${line} is not one gh-actions-lock writes`,
    );
  }
});

test("a sync PR that adds, deletes or breaks the lock fails", () => {
  assertRejected(
    verify({ before: null, after: lock() }),
    `not a managed destination for ${TARGET}`,
  );
  assertRejected(verify({ after: null }), "deleted; sync never deletes");
  const broken = verify({ after: "dependencies: [\n" });
  assert.equal(broken.status, 1, broken.stderr);
  assert.match(broken.stderr, /the locks could not be compared/u);
});

test("a comparison that dies without a word fails", () => {
  assertRejected(
    verify({
      after: lock({ ci: CI_NEW }),
      stubs: { node: "#!/bin/sh\nexit 137\n" },
    }),
    "could not be compared with the merge base",
  );
});
