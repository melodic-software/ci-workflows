"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { TARGET, git, spawnScript, write } = require("./check-managed-files-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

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

function makeFixture() {
  const dir = makeTemporaryDirectory("managed-annot-");
  const standards = path.join(dir, "standards");
  const target = path.join(dir, "target");
  fs.mkdirSync(standards);
  fs.mkdirSync(target);

  git(standards, "init", "--quiet", "--initial-branch=main");
  write(standards, "distribution/sync-manifest.mjs", "// marker\n");
  write(standards, "distribution/sync-manifest.sh", STUB_ENGINE, 0o755);
  write(standards, "fixture-map.tsv", `${TARGET}\tsrc/config.txt\tmanaged/config.txt\n`);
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

test("check-managed-files run.sh and verify-sync.sh each emit one %0A-encoded ::error:: annotation top-to-bottom", () => {
  const fx = makeFixture();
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
    const result = spawnScript(fx, script);
    assert.equal(result.status, 1, result.stderr);
    const errorLines = result.stderr.split(/\r?\n/u).filter((line) => line.startsWith("::error::"));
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

test("the stated fix for a hand-edit clears the check, and an unmapped path points at the manifest", () => {
  const fx = makeFixture();
  const engine = path.join(fx.standards, "distribution", "sync-manifest.sh");
  const runCheck = () => spawnScript(fx, "run.sh", { HEAD_REF: "HEAD" });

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

const SOURCE_TEXT = "config v2\n";

function runWithFileList(fx, blobs) {
  const list = path.join(makeTemporaryDirectory("managed-list-"), "pr-7");
  fs.writeFileSync(list, "managed/config.txt\0");
  fs.writeFileSync(path.join(path.dirname(list), "blobs-pr-7"), blobs);
  return spawnScript(fx, "run.sh", { CHANGED_PATHS_FILE: list });
}

test("a managed file that equals its standards source is no hand-edit, by diff and by file list", () => {
  const fx = makeFixture();
  write(fx.target, "managed/config.txt", SOURCE_TEXT);
  git(fx.target, "commit", "--quiet", "--all", "--message", "copy of the source");
  const byDiff = spawnScript(fx, "run.sh", { HEAD_REF: "HEAD" });
  assert.equal(byDiff.status, 0, byDiff.stderr);
  assert.match(byDiff.stdout, /managed\/config\.txt equals src\/config\.txt/u);

  const blob = git(fx.target, "rev-parse", "HEAD:managed/config.txt");
  const byList = runWithFileList(fx, `${blob} managed/config.txt\0`);
  assert.equal(byList.status, 0, byList.stderr);
});

test("a managed file is refused when it differs from its source, is deleted, or only changes its mode", () => {
  const fx = makeFixture();
  const tampered = git(fx.target, "rev-parse", "HEAD:managed/config.txt");
  assert.equal(runWithFileList(fx, `${tampered} managed/config.txt\0`).status, 1);
  assert.equal(runWithFileList(fx, "").status, 1);

  git(fx.target, "rm", "--quiet", "managed/config.txt");
  git(fx.target, "commit", "--quiet", "--message", "delete");
  assert.equal(spawnScript(fx, "run.sh", { HEAD_REF: "HEAD" }).status, 1);

  write(fx.target, "managed/config.txt", SOURCE_TEXT);
  git(fx.target, "add", "--all");
  git(fx.target, "commit", "--quiet", "--message", "in step with standards");
  const base = git(fx.target, "rev-parse", "HEAD");
  git(fx.target, "update-index", "--chmod=+x", "managed/config.txt");
  git(fx.target, "commit", "--quiet", "--message", "mode only");
  assert.equal(spawnScript(fx, "run.sh", { BASE_REF: base, HEAD_REF: "HEAD" }).status, 1);
});

const FORMS = ".github/ISSUE_TEMPLATE";

function commitForms(fx, forms) {
  for (const [name, text] of Object.entries(forms)) write(fx.target, `${FORMS}/${name}`, text);
  git(fx.target, "add", "--all");
  git(fx.target, "commit", "--quiet", "--message", "forms");
  return git(fx.target, "rev-parse", "HEAD");
}

function checkForms({ synced, before = {}, change }) {
  const fx = makeFixture();
  if (synced) {
    write(fx.standards, "fixture-map.tsv", `${TARGET}\tsrc/task.yml\t${FORMS}/task.yml\n`);
  }
  const base = commitForms(fx, { "task.yml": "name: Task\n", ...before });
  change(fx);
  const { status, stderr } = spawnScript(fx, "run.sh", { BASE_REF: base, HEAD_REF: "HEAD" });
  return { status, stderr };
}

test("beside synced issue forms, a file that the sync does not own fails with its path and both fixes", () => {
  const change = (fx) => commitForms(fx, { "own.yml": "name: Own\n", "config.yml": "a: 1\n" });
  const refused = checkForms({ synced: true, change });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(
    refused.stderr,
    /^::error::This PR adds or changes files in \.github\/ISSUE_TEMPLATE .*Fix: delete each path below\..*Not a fix: .*Paths:%0A {2}- \.github\/ISSUE_TEMPLATE\/own\.yml$/mu,
  );
  assert.equal(checkForms({ synced: false, change }).status, 0);
});

test("a form that the sync does not own fails when git would quote its name", () => {
  const { status, stderr } = checkForms({
    synced: true,
    change: (fx) => commitForms(fx, { "größe.yml": "name: Own\n" }),
  });
  assert.equal(status, 1, stderr);
  assert.match(stderr, /Paths:%0A {2}- \.github\/ISSUE_TEMPLATE\/größe\.yml$/mu);
});

test("deleting a form that the sync does not own passes", () => {
  const { status, stderr } = checkForms({
    synced: true,
    before: { "own.yml": "name: Own\n", "größe.yml": "name: Own\n" },
    change: (fx) => {
      git(fx.target, "rm", "--quiet", `${FORMS}/own.yml`, `${FORMS}/größe.yml`);
      git(fx.target, "commit", "--quiet", "--message", "delete");
    },
  });
  assert.equal(status, 0, stderr);
});
