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

const MANAGED = "managed/config.txt";
const SOURCE_TEXT = "config v2\n";

function commitHead(fx, change) {
  change(fx.target);
  git(fx.target, "add", "--all");
  git(fx.target, "commit", "--quiet", "--message", "change");
}

function pathList(fx, base) {
  const directory = makeTemporaryDirectory("managed-list-");
  const names = git(fx.target, "diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`);
  fs.writeFileSync(path.join(directory, "pr-7"), names);
  return directory;
}

function runByFileList(fx, base, { truncated = false, failures = 0 } = {}) {
  const paths = pathList(fx, base);
  const tree = git(
    fx.target,
    "ls-tree",
    "-r",
    "-z",
    "--format=%(objectmode) %(objectname) %(path)",
    "HEAD",
  )
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [mode, sha, ...name] = line.split(" ");
      return { path: name.join(" "), mode, sha };
    });
  const outside = makeTemporaryDirectory("managed-outside-");
  write(outside, "tree.json", JSON.stringify({ truncated, tree }));
  write(
    outside,
    "bin/gh",
    `#!/usr/bin/env bash
[[ $GH_TOKEN == fixture-token ]] && cat "${outside}/tree.json"
echo call >>"${outside}/calls"
(($(wc -l <"${outside}/calls") > ${failures}))
`,
    0o755,
  );
  write(outside, "bin/sleep", "#!/usr/bin/env bash\n", 0o755);
  return spawnScript({ ...fx, target: outside }, "run.sh", {
    HEAD_REF: git(fx.target, "rev-parse", "HEAD"),
    CHANGED_PATHS_FILE: path.join(paths, "pr-7"),
    HEAD_FILES_TOKEN: "fixture-token",
    PATH: `${outside}/bin:${process.env.PATH}`,
  });
}

const ROUTES = {
  clone: (fx, base) => spawnScript(fx, "run.sh", { BASE_REF: base, HEAD_REF: "HEAD" }),
  "file list": runByFileList,
  "merge queue": (fx, base) =>
    spawnScript(fx, "run-merge-group.sh", { HEAD_REF: "HEAD", PATHS_DIR: pathList(fx, base) }),
};

const besideCopies = (change) => (target) => {
  change(target);
  for (const end of [" ", "\t", "\n"]) write(target, `${MANAGED}${end}`, SOURCE_TEXT);
};
const remove = (target) => fs.rmSync(path.join(target, MANAGED));
const link = (target) => {
  remove(target);
  fs.symlinkSync(SOURCE_TEXT, path.join(target, MANAGED));
};
const REFUSED = {
  "other content": (target) => write(target, MANAGED, "tampered again\n"),
  "other content beside look-alike copies": besideCopies((target) =>
    write(target, MANAGED, "tampered again\n"),
  ),
  "a deletion": remove,
  "a deletion beside look-alike copies": besideCopies(remove),
  "a symlink with the source as its target": link,
  "the source with another file mode": (target) => write(target, MANAGED, SOURCE_TEXT, 0o755),
};

for (const [route, run] of Object.entries(ROUTES)) {
  test(`${route}: a managed file that equals its standards source is no hand-edit`, () => {
    const fx = makeFixture();
    commitHead(fx, (target) => write(target, MANAGED, SOURCE_TEXT));
    const result = run(fx, fx.head);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /managed\/config\.txt equals src\/config\.txt/u);
  });

  for (const [name, change] of Object.entries(REFUSED)) {
    test(`${route}: refuses ${name}`, () => {
      const fx = makeFixture();
      commitHead(fx, change);
      const result = run(fx, fx.head);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /- managed\/config\.txt \(source/u);
    });
  }
}

test("file list: the engine from standards never sees the token", () => {
  const fx = makeFixture();
  commitHead(fx, (target) => write(target, MANAGED, SOURCE_TEXT));
  const seen = path.join(makeTemporaryDirectory("managed-token-"), "seen");
  const probe = `env >>"${seen}"\ncommand=$1`;
  write(
    fx.standards,
    "distribution/sync-manifest.sh",
    STUB_ENGINE.replace("command=$1", () => probe),
    0o755,
  );
  assert.equal(runByFileList(fx, fx.head).status, 0);
  const environment = fs.readFileSync(seen, "utf8");
  assert.match(environment, /^STANDARDS_ROOT=/mu);
  assert.doesNotMatch(environment, /fixture-token/u);
});

test("file list: reads the head commit again after a failed call", () => {
  const fx = makeFixture();
  commitHead(fx, (target) => write(target, MANAGED, SOURCE_TEXT));
  const result = runByFileList(fx, fx.head, { failures: 2 });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /::warning::/u);
});

for (const [problem, options] of [
  ["GitHub did not answer", { failures: 3 }],
  ["GitHub cut the list off", { truncated: true }],
]) {
  test(`file list: refuses a copy of the source and says that ${problem}`, () => {
    const fx = makeFixture();
    commitHead(fx, (target) => write(target, MANAGED, SOURCE_TEXT));
    const result = runByFileList(fx, fx.head, options);
    assert.equal(result.status, 1);
    assert.ok(result.stdout.includes(`(${problem}), so every managed file counts as edited`));
    assert.match(result.stderr, /- managed\/config\.txt \(source/u);
  });
}

test("merge queue: judges the merged file, not the copy in the pull request", () => {
  const fx = makeFixture();
  commitHead(fx, (target) => write(target, MANAGED, SOURCE_TEXT));
  const paths = pathList(fx, fx.head);
  commitHead(fx, (target) => write(target, MANAGED, `${SOURCE_TEXT}from another pull request\n`));
  const result = spawnScript(fx, "run-merge-group.sh", { HEAD_REF: "HEAD", PATHS_DIR: paths });
  assert.equal(result.status, 1, result.stdout);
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
