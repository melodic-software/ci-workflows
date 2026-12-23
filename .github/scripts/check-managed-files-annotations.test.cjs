"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const actionDir = path.join(__dirname, "..", "actions", "check-managed-files");
const TARGET = "melodic-software/target";

const STUB_ENGINE = `#!/usr/bin/env bash
set -euo pipefail
command=$1
shift
while (($#)); do
  case $1 in
    --source-root) source_root=$2 ;;
    --target) target=$2 ;;
    --target-root) target_root=$2 ;;
    *) exit 2 ;;
  esac
  shift 2
done
while IFS=$'\\t' read -r t source dest; do
  [[ $t == "$target" ]] || continue
  case $command in
    dest-paths) printf '%s\\n' "$dest" ;;
    mappings) printf -- '- **config**: \`%s\` → \`%s\` (mode \`100644\`)\\n' "$source" "$dest" ;;
    retired-paths) ;;
    apply)
      mkdir -p "$(dirname "$target_root/$dest")"
      cp "$source_root/$source" "$target_root/$dest"
      ;;
  esac
done <"$source_root/fixture-map.tsv"
`;

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv,
    encoding: "utf8",
  }).trim();
}

function write(root, file, content, mode = 0o644) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  fs.chmodSync(full, mode);
}

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "managed-annot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const standards = path.join(dir, "standards");
  const target = path.join(dir, "target");
  fs.mkdirSync(standards);
  fs.mkdirSync(target);

  git(standards, "init", "--quiet", "--initial-branch=main");
  write(standards, "distribution/sync-manifest.mjs", "// marker\n");
  write(standards, "distribution/sync-manifest.sh", STUB_ENGINE, 0o755);
  write(
    standards,
    "fixture-map.tsv",
    `${TARGET}\tsrc/config.txt\tmanaged/config.txt\n`,
  );
  write(standards, "src/config.txt", "config v2\n");
  git(standards, "add", "--all");
  git(standards, "commit", "--quiet", "--message", "standards");

  git(target, "init", "--quiet", "--initial-branch=main");
  write(target, "managed/config.txt", "config v1\n");
  git(target, "add", "--all");
  git(target, "commit", "--quiet", "--message", "base");
  const base = git(target, "rev-parse", "HEAD");
  write(target, "managed/config.txt", "tampered\n");
  git(target, "add", "--all");
  git(target, "commit", "--quiet", "--message", "head");
  return {
    standards,
    target,
    base,
    head: git(target, "rev-parse", "HEAD"),
  };
}

test("check-managed-files run.sh and verify-sync.sh each emit one %0A-encoded ::error:: annotation top-to-bottom", (t) => {
  const fx = makeFixture(t);
  for (const [script, expectedOrder] of [
    [
      "run.sh",
      [
        "This PR edits sync-manifest-managed files, which belong to melodic-software/standards.",
        "Fix: undo the change to each path below here, and make it in the source file in melodic-software/standards.",
        "Not a fix: a local edit here,",
        "Managed paths touched:",
        "  - managed/config.txt (source: src/config.txt in melodic-software/standards)",
      ],
    ],
    [
      "verify-sync.sh",
      [
        "Standards-sync PR does not match standards main",
        "  - managed/config.txt: differs from apply",
        "Re-run the standards sync to regenerate this PR; do not hand-edit a sync PR.",
      ],
    ],
  ]) {
    const result = spawnSync("bash", [path.join(actionDir, script)], {
      cwd: fx.target,
      env: {
        ...gitEnv,
        REPOSITORY: TARGET,
        BASE_REF: fx.base,
        HEAD_REF: fx.head,
        STANDARDS_ROOT: fx.standards,
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    const errorLines = result.stderr
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("::error::"));
    assert.equal(
      errorLines.length,
      1,
      `${script} must emit exactly one ::error:: line, got:\n${result.stderr}`,
    );
    assert.match(errorLines[0], /%0A/u);
    let cursor = -1;
    for (const fragment of expectedOrder) {
      const idx = errorLines[0].indexOf(fragment);
      assert.ok(
        idx > cursor,
        `${script} annotation must place "${fragment}" after index ${cursor}: ${errorLines[0]}`,
      );
      cursor = idx;
    }
  }
});

test("the stated fix for a hand-edit clears the check, and an unmapped path points at the manifest", (t) => {
  const fx = makeFixture(t);
  const engine = path.join(fx.standards, "distribution", "sync-manifest.sh");
  const runCheck = () =>
    spawnSync("bash", [path.join(actionDir, "run.sh")], {
      cwd: fx.target,
      env: {
        ...gitEnv,
        REPOSITORY: TARGET,
        BASE_REF: fx.base,
        HEAD_REF: "HEAD",
        STANDARDS_ROOT: fx.standards,
      },
      encoding: "utf8",
    });

  fs.writeFileSync(engine, STUB_ENGINE.replace("mappings)", "unknown)"));
  const unmapped = runCheck();
  assert.equal(unmapped.status, 1, unmapped.stderr);
  assert.match(
    unmapped.stderr,
    /- managed\/config\.txt \(source: see distribution\/sync-manifest\.yml in melodic-software\/standards\)/u,
  );

  git(fx.target, "checkout", "--quiet", fx.base, "--", "managed/config.txt");
  git(fx.target, "commit", "--quiet", "--message", "undo");
  const undone = runCheck();
  assert.equal(undone.status, 0, undone.stderr);
});
