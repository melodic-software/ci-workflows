import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { makeBiomeStandards } from "./biome-fixture.mjs";
import { listDifferences, readFolderState } from "./folder-state.mjs";
import {
  changeFixtureRepo,
  withTool,
  writeFiles,
  writePinnedTool,
  writeStandards,
} from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { withFilesReplaced } from "./tools/base-config.mjs";
import { createRepoSnapshot, listChanges } from "./tools/git-snapshots.mjs";
import { makeTemporaryFolder, removeAbandonedFolders } from "./tools/temporary-folders.mjs";
import { withWorkingCopy } from "./tools/working-copy.mjs";

const POSIX_ONLY = { skip: process.platform === "win32" };
const ENGINE = path.join(import.meta.dirname, "run.mjs");
const FOLDER_STATE = path.join(import.meta.dirname, "folder-state.mjs");

const KNIP_FINDING = JSON.stringify({
  issues: [{ file: "src/a.mjs", exports: [{ name: "a", line: 1, col: 1 }] }],
});
const REPORTS = {
  biome: { text: JSON.stringify({ summary: {}, diagnostics: [] }), status: 0 },
  hadolint: { text: "[]", status: 0 },
  knip: { text: KNIP_FINDING, status: 1 },
  ruff: { text: "[]", status: 0 },
};

const comparingTool = ({ text, status }) => `#!${process.execPath}
const fs = require("node:fs");
const { listDifferences, readFolderState } = require(${JSON.stringify(FOLDER_STATE)});
const before = JSON.parse(fs.readFileSync(process.env.STATE_BEFORE, "utf8"));
const changed = listDifferences(before, readFolderState(process.env.CHECKED_FOLDER));
const call = { cwd: process.cwd(), changed };
fs.appendFileSync(process.env.TOOL_CALLS, JSON.stringify(call) + "\\n");
console.log(${JSON.stringify(text)});
process.exit(${String(status)});
`;

function prepare(t, { tool, script, ...change }) {
  const { dir, gitEnv, git } = changeFixtureRepo(change);
  const outside = makeTemporaryDirectory("sa-untouched-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git("add", "--all");
  const old = new Date(Date.now() - 60_000);
  for (const file of Object.keys(change.base)) {
    if (fs.existsSync(path.join(dir, file))) fs.utimesSync(path.join(dir, file), old, old);
  }
  writePinnedTool(outside, tool, script);
  const env = {
    ...gitEnv,
    CHECKED_FOLDER: dir,
    PATH: `${outside}${path.delimiter}${gitEnv.PATH}`,
    RUNNER_TEMP: outside,
    STATE_BEFORE: path.join(outside, "before.json"),
    TOOL_CALLS: path.join(outside, "calls"),
  };
  const before = readFolderState(dir);
  fs.writeFileSync(env.STATE_BEFORE, JSON.stringify(before));
  return { dir, env, before, outside };
}

const KNIP_CHANGE = {
  tool: "knip",
  base: {
    "package.json": JSON.stringify({ name: "x", type: "module" }),
    "knip.json": JSON.stringify({ entry: ["src/index.mjs"] }),
    "src/index.mjs": "export {};\n",
    "src/a.mjs": "export {};\n",
  },
  edit: {
    "knip.json": JSON.stringify({ entry: ["src/index.mjs", "src/a.mjs"] }),
    "src/a.mjs": "export const a = 1;\n",
  },
};

const CASES = [
  { ...KNIP_CHANGE, how: "edits knip.json", runs: 5 },
  {
    ...KNIP_CHANGE,
    how: "edits knip.json beside installed packages",
    untracked: { "node_modules/dep/package.json": "{}" },
    runs: 5,
  },
  {
    tool: "ruff",
    how: "edits ruff.toml",
    base: { "ruff.toml": "line-length = 88\n", "a.py": "x = 1\n" },
    edit: { "ruff.toml": "line-length = 99\n", "a.py": "x = 2\n" },
  },
  {
    tool: "biome",
    how: "edits biome.json",
    base: { "biome.json": "{}", "a.ts": "export {};\n" },
    edit: { "biome.json": '{ "root": true }', "a.ts": "export const a = 1;\n" },
  },
  {
    tool: "hadolint",
    how: "edits a Dockerfile",
    base: { Dockerfile: "FROM alpine:3.20\n" },
    edit: { Dockerfile: "FROM alpine:3.21\n" },
    runs: 2,
  },
];

function makeStandards(tool) {
  if (tool === "biome") return makeBiomeStandards();
  const dir = makeTemporaryDirectory("sa-untouched-std-");
  writeStandards(dir, { ".hadolint.yaml": "ignored: []\n" });
  return dir;
}

const readCalls = ({ TOOL_CALLS }) =>
  fs.readFileSync(TOOL_CALLS, "utf8").trim().split("\n").map(JSON.parse);

for (const { how, runs, untracked = {}, ...change } of CASES) {
  const { tool } = change;
  test(`the folder stays as it is while ${tool} checks a change that ${how}`, POSIX_ONLY, (t) => {
    const script = comparingTool(REPORTS[tool]);
    const { dir, env } = prepare(t, { ...change, script, edit: { ...change.edit, ...untracked } });
    const before = JSON.parse(fs.readFileSync(env.STATE_BEFORE, "utf8"));
    runStaticAnalysisCheck({
      tool,
      rootDir: dir,
      baseRef: "HEAD",
      mode: "auto",
      env,
      standardsDir: makeStandards(tool),
    });
    const calls = readCalls(env);
    assert.deepEqual(
      calls.flatMap(({ changed }) => changed),
      [],
    );
    assert.deepEqual(listDifferences(before, readFolderState(dir)), []);
    assert.ok(calls.some(({ cwd }) => cwd === fs.realpathSync(dir)));
    assert.ok(calls.some(({ cwd }) => cwd !== fs.realpathSync(dir)));
    if (runs !== undefined) assert.equal(calls.length, runs);
  });
}

test("ruff leaves no cache in the folder", withTool("ruff"), (t) => {
  const { dir, gitEnv, git } = changeFixtureRepo({
    base: { "a.py": "x = 1\n" },
    edit: { "a.py": "x = 2\n" },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git("add", "--all");
  const before = readFolderState(dir);
  const check = { tool: "ruff", rootDir: dir, baseRef: "HEAD", mode: "auto", env: gitEnv };
  assert.equal(runStaticAnalysisCheck(check).ok, true);
  assert.deepEqual(listDifferences(before, readFolderState(dir)), []);
});

const WAITS_IN_COPY = `#!${process.execPath}
const fs = require("node:fs");
if (process.cwd() !== fs.realpathSync(process.env.CHECKED_FOLDER)) {
  fs.writeFileSync(process.env.TOOL_CALLS, String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
}
console.log('{"issues":[]}');
`;

async function waitForText(file) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (text !== "") return text;
    await delay(10);
  }
  throw new Error(`${file} did not appear`);
}

const listOwned = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith("sa-run-"));

test("a run that is killed in the base run leaves the folder as it was", POSIX_ONLY, async (t) => {
  const { dir, env, before, outside } = prepare(t, { ...KNIP_CHANGE, script: WAITS_IN_COPY });
  const temp = path.join(outside, "temp");
  fs.mkdirSync(temp);
  const engineEnv = { ...env, BASE_REF: "HEAD", ROOT_DIR: dir, TMPDIR: temp };
  const engine = spawn(process.execPath, [ENGINE, "--tools=knip", "--mode=auto"], {
    cwd: dir,
    env: engineEnv,
    stdio: "ignore",
  });
  const closed = new Promise((resolve) => {
    engine.once("close", (_code, signal) => resolve(signal));
  });
  const tool = Number(await waitForText(env.TOOL_CALLS));
  engine.kill("SIGKILL");
  assert.equal(await closed, "SIGKILL");
  process.kill(tool, "SIGKILL");

  assert.deepEqual(listDifferences(before, readFolderState(dir)), []);
  assert.equal(listOwned(temp).length, 1);
  execFileSync(process.execPath, [ENGINE, "--tools=hadolint"], { cwd: dir, env: engineEnv });
  assert.deepEqual(listOwned(temp), []);
});

test("an edit that the developer makes during the base run stays", POSIX_ONLY, (t) => {
  const script = `#!${process.execPath}
const fs = require("node:fs");
const checked = process.env.CHECKED_FOLDER;
if (process.cwd() !== fs.realpathSync(checked)) {
  for (const file of ["knip.json", "src/a.mjs"]) fs.writeFileSync(checked + "/" + file, "edited");
}
console.log('{"issues":[]}');
`;
  const { dir, env } = prepare(t, { ...KNIP_CHANGE, script });
  runStaticAnalysisCheck({ tool: "knip", rootDir: dir, baseRef: "HEAD", mode: "auto", env });
  for (const file of ["knip.json", "src/a.mjs"]) {
    assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), "edited");
  }
});

test("only folders that no running process owns are removed", POSIX_ONLY, (t) => {
  const kept = makeTemporaryFolder("kept");
  const ended = Number(
    execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).trim(),
  );
  const abandoned = kept.replace(`-${String(process.pid)}-`, `-${String(ended)}-`);
  const foreign = kept.replace("sa-run-", "other-run-");
  for (const folder of [abandoned, foreign]) fs.mkdirSync(folder);
  t.after(() => {
    for (const folder of [kept, abandoned, foreign]) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
  removeAbandonedFolders();
  assert.deepEqual([kept, abandoned, foreign].map(fs.existsSync), [true, false, true]);
});

test(
  "a copy holds the folder with the given files over it, and Git works in it",
  POSIX_ONLY,
  (t) => {
    const { dir, env, before } = prepare(t, {
      tool: "knip",
      script: "",
      base: {
        ".gitignore": "node_modules/\n*.log\n",
        "kept.txt": "kept\n",
        "gone.txt": "gone\n",
        "sub/edited.txt": "base\n",
      },
      baseLinks: { near: "kept.txt", far: "../outside.txt" },
      edit: { "sub/edited.txt": "edited\n" },
    });
    fs.rmSync(path.join(dir, "gone.txt"));
    writeFiles(dir, { "new.txt": "new\n", "run.log": "log\n", "node_modules/dep/a.js": "a\n" });
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
    const index = before[path.join(".git", "index")];
    const status = git(dir, "--no-optional-locks", "status", "--porcelain");

    withWorkingCopy(path.join(dir, "sub"), [], (copy) => {
      assert.equal(git(copy, "status", "--porcelain", "--", ":/", ":!/far"), status);
      assert.equal(git(copy, "rev-parse", "--show-prefix"), "sub/\n");
      assert.equal(git(copy, "rev-parse", "HEAD"), git(dir, "rev-parse", "HEAD"));
    });
    const entries = [
      { file: "sub/edited.txt", content: "base\n" },
      { file: "kept.txt", content: null },
    ];
    withFilesReplaced(dir, entries, (copy) => {
      const read = (file) => fs.readFileSync(path.join(copy, file), "utf8");
      assert.equal(read("sub/edited.txt"), "base\n");
      assert.equal(read("node_modules/dep/a.js"), "a\n");
      assert.equal(read("run.log"), "log\n");
      assert.equal(read("new.txt"), "new\n");
      assert.deepEqual(
        ["kept.txt", "gone.txt"].map((file) => fs.existsSync(path.join(copy, file))),
        [false, false],
      );
      assert.equal(fs.readlinkSync(path.join(copy, "near")), "kept.txt");
      assert.equal(
        fs.readlinkSync(path.join(copy, "far")),
        path.join(fs.realpathSync(dir), "../outside.txt"),
      );
      git(copy, "add", "--all");
    });
    assert.deepEqual(readFolderState(dir)[path.join(".git", "index")], index);
  },
);

test("files put into an ignored folder do not reach the checked folder", POSIX_ONLY, (t) => {
  const { dir } = prepare(t, {
    tool: "knip",
    script: "",
    base: { ".gitignore": "/out/one.txt\n/out/deep/\n", "kept.txt": "kept\n" },
    edit: { "out/one.txt": "one\n", "out/deep/er/two.txt": "two\n" },
  });
  const before = readFolderState(dir);
  const entries = [
    { file: "out/one.txt", content: "base\n" },
    { file: "out/deep/er/two.txt", content: "base\n" },
  ];
  for (const [given, expected] of [
    [[], ["one\n", "two\n"]],
    [entries, ["base\n", "base\n"]],
  ]) {
    const contents = withFilesReplaced(dir, given, (copy) =>
      entries.map(({ file }) => fs.readFileSync(path.join(copy, file), "utf8")),
    );
    assert.deepEqual(contents, expected);
  }
  assert.deepEqual(listDifferences(before, readFolderState(dir)), []);
});

test("an error names the checked folder and not the copy", POSIX_ONLY, (t) => {
  const { dir } = prepare(t, { tool: "knip", script: "", base: { "a.txt": "a\n" } });
  assert.throws(
    () =>
      withWorkingCopy(dir, [], (copy) => {
        throw new Error(`cannot read ${copy}/a.txt`);
      }),
    { message: `cannot read ${dir}/a.txt` },
  );
});

test("a list of changes leaves the index as it was", (t) => {
  const { dir, before } = prepare(t, { tool: "knip", script: "", base: { "a.txt": "a\n" } });
  assert.deepEqual(listChanges(dir, "HEAD").changedAll, []);
  assert.deepEqual(listDifferences(before, readFolderState(dir)), []);
});

test("an edit of the same size in the second of the last git add is a change", async (t) => {
  const { dir, git } = changeFixtureRepo({ base: { "a.py": "x = 0\n" }, edit: {} });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nextSecond = () => delay(1010 - (Date.now() % 1000));
  await nextSecond();
  fs.utimesSync(path.join(dir, "a.py"), new Date(), new Date());
  git("add", "--all");
  writeFiles(dir, { "a.py": "x = 2\n" });
  await nextSecond();
  assert.deepEqual(createRepoSnapshot(dir, "HEAD").changedAll, ["a.py"]);
});
