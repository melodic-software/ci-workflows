import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { listDifferences, readFolderState } from "./folder-state.mjs";
import { changeFixtureRepo, writePinnedTool, writeStandards } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { createRepoSnapshot } from "./tools/git-snapshots.mjs";

const MOVED = "a = 1\nb = 2\nc = 3\nd = 4\n";

function prepare(t, change) {
  const repository = changeFixtureRepo(change);
  const outside = makeTemporaryDirectory("sa-new-files-");
  t.after(() => fs.rmSync(repository.dir, { recursive: true, force: true }));
  const list = (...files) => {
    const file = path.join(outside, "list");
    fs.writeFileSync(file, files.map((name) => `${name}\0`).join(""));
    return file;
  };
  return { ...repository, outside, list };
}

test("no Git maintenance changes the folder while a test reads it", (t) => {
  const trace = path.join(makeTemporaryDirectory("sa-git-trace-"), "trace");
  t.after(() => delete process.env.GIT_TRACE);
  process.env.GIT_TRACE = trace;
  prepare(t, { base: { "a.py": "x = 1\n" } });
  const commands = fs.readFileSync(trace, "utf8");
  assert.match(commands, /built-in: git commit/u);
  assert.doesNotMatch(commands, /\bmaintenance run\b/u);
});

test("a listed new file counts as git add would count it, and nothing in the folder changes", (t) => {
  const { dir, git, list } = prepare(t, {
    base: { "kept.py": "x = 1\n", "old.py": MOVED },
    remove: ["old.py"],
    edit: { "moved.py": MOVED, "new [1].py": "x = 2\n", "unlisted.py": "x = 3\n" },
  });
  const before = readFolderState(dir);
  const newFilesList = list("moved.py", "new [1].py");
  const snapshot = createRepoSnapshot(dir, "HEAD", { newFilesList });
  assert.deepEqual(snapshot.changedAll, ["moved.py", "new [1].py"]);
  assert.deepEqual([...snapshot.renames], [["old.py", "moved.py"]]);
  assert.deepEqual(snapshot.repoFiles, ["kept.py", "moved.py", "new [1].py"]);
  assert.deepEqual(listDifferences(before, readFolderState(dir)), []);

  git("add", "--", "moved.py", "new [1].py");
  const { changedAll, renames, repoFiles } = createRepoSnapshot(dir, "HEAD");
  assert.deepEqual(
    { changedAll, renames, repoFiles },
    { changedAll: snapshot.changedAll, renames: snapshot.renames, repoFiles: snapshot.repoFiles },
  );
});

test("a mistake in a listed new file blocks, and one in an unlisted file does not", (t) => {
  const { dir, gitEnv, outside, list } = prepare(t, {
    base: { "README.md": "x\n" },
    edit: { Dockerfile: "FROM alpine:latest\n" },
  });
  writePinnedTool(
    outside,
    "hadolint",
    `#!${process.execPath}
console.log(JSON.stringify([{ file: "Dockerfile", line: 1, column: 1, level: "error", code: "DL3007", message: "planted" }]));
process.exit(1);
`,
  );
  const standardsDir = makeTemporaryDirectory("sa-new-files-std-");
  writeStandards(standardsDir, { ".hadolint.yaml": "ignored: []\n" });
  const check = (env) =>
    runStaticAnalysisCheck({
      tool: "hadolint",
      rootDir: dir,
      baseRef: "HEAD",
      mode: "auto",
      env: { ...gitEnv, PATH: `${outside}${path.delimiter}${gitEnv.PATH}`, ...env },
      standardsDir,
    });
  assert.equal(check({}).ok, true);
  const { ok, blockingFindings } = check({ AUTOMATION_SA_NEW_FILES_LIST: list("Dockerfile") });
  assert.equal(ok, false);
  assert.deepEqual(
    blockingFindings.map(({ file, line }) => [file, line]),
    [["Dockerfile", 1]],
  );
});
