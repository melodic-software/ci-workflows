import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { locate, runKnip } from "./check-fixture.mjs";
import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { createRepoSnapshot, readBaseEntries } from "./tools/git-snapshots.mjs";
import { openKnipCache, openRootCache } from "./tools/knip-cache.mjs";

const FIXTURE = {
  "package.json": JSON.stringify({
    name: "knip-cache-fixture",
    type: "module",
    imports: { "#part": "./src/one.mjs" },
  }),
  "knip.json": JSON.stringify({ entry: ["src/index.mjs"], project: ["src/**/*.mjs"] }),
  "tsconfig.json": JSON.stringify({ extends: ["./config/strict"] }),
  "config/strict.json": JSON.stringify({ extends: "./paths.json" }),
  "config/paths.json": JSON.stringify({
    compilerOptions: { paths: { "@/*": ["../src/a/*"] } },
  }),
  "src/index.mjs":
    'import "#part";\nimport "@/m.mjs";\nimport { used } from "./lib.mjs";\nused();\n',
  "src/lib.mjs": "export const used = () => {};\n",
  "src/one.mjs": "console.log(1);\n",
  "src/two.mjs": "console.log(2);\n",
  "src/a/m.mjs": "console.log(3);\n",
  "src/b/m.mjs": "console.log(4);\n",
};

function createRunner(t, files = FIXTURE) {
  const repository = initFixtureRepo(files);
  const cache = makeTemporaryDirectory("sa-knip-cache-");
  t.after(() => {
    for (const dir of [repository.dir, cache]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const run = (env) => {
    const { result } = runKnip(
      { ...repository, gitEnv: { ...repository.gitEnv, ...env } },
      { mode: "enforcing" },
    );
    return locate(result.blockingFindings);
  };
  return {
    ...repository,
    cache,
    withCache: () => run({ AUTOMATION_SA_RESULTS_CACHE_DIR: cache }),
    withoutCache: () => run({ AUTOMATION_SA_RESULTS_CACHE_DIR: "" }),
  };
}

const CLEAN = Object.fromEntries(
  Object.entries(FIXTURE).filter(([file]) => !["src/two.mjs", "src/b/m.mjs"].includes(file)),
);

test("knip reports with a cache what it reports without one, before and after each edit", (t) => {
  const { dir, withCache, withoutCache } = createRunner(t, CLEAN);
  assert.deepEqual(withCache(), []);
  const edits = [
    { "src/lib.mjs": "export const used = () => {};\nexport const unused = 1;\n" },
    { "src/lib.mjs": FIXTURE["src/lib.mjs"] },
    { "src/two.mjs": FIXTURE["src/two.mjs"], "src/b/m.mjs": FIXTURE["src/b/m.mjs"] },
    { "package.json": FIXTURE["package.json"].replace("one.mjs", "two.mjs") },
    { "config/paths.json": FIXTURE["config/paths.json"].replace("src/a", "src/b") },
  ];
  const reports = edits.map((edit) => {
    writeFiles(dir, edit);
    const report = withoutCache();
    assert.deepEqual(withCache(), report, Object.keys(edit).join(", "));
    return report;
  });
  assert.equal(new Set(reports.map(String)).size, edits.length);
});

test("a finding that only the cache still has is not reported", (t) => {
  const { dir, cache, withCache } = createRunner(t, {
    ...CLEAN,
    "src/lib.mjs": "export const used = () => {};\nexport const extra = 1;\n",
  });
  assert.equal(withCache().length, 1);
  const lib = path.join(dir, "src/lib.mjs");
  const { atime, mtime } = fs.statSync(lib);
  fs.writeFileSync(lib, "export const used = () => {};\n       const extra = 1;\n");
  fs.utimesSync(lib, atime, mtime);
  assert.deepEqual(withCache(), []);
  assert.ok(fs.readdirSync(cache, { recursive: true }).some((file) => file.includes("root-graph")));
});

test("the cache of a package is new until knip has filled it", (t) => {
  const { dir, cache, withCache } = createRunner(t, CLEAN);
  const isNew = () => {
    const env = { AUTOMATION_SA_RESULTS_CACHE_DIR: cache };
    const cacheDir = openKnipCache({
      rootDir: dir,
      env,
      snapshot: createRepoSnapshot(dir, "HEAD"),
    });
    return openRootCache(cacheDir, ".").isNew;
  };
  assert.equal(isNew(), true);
  withCache();
  assert.equal(isNew(), false);
  writeFiles(dir, { "tsconfig.json": "{}" });
  assert.equal(isNew(), true);
});

test("files of the base branch are read however long their list is", (t) => {
  const { dir } = createRunner(t, CLEAN);
  const absent = Array.from({ length: 40_000 }, (_, index) => `${"folder/".repeat(10)}${index}`);
  const entries = readBaseEntries(dir, "HEAD", [...absent, "src/lib.mjs"]);
  assert.equal(String(entries.at(-1).content), CLEAN["src/lib.mjs"]);
  assert.equal(entries[0].content, null);
});

test("a folder named like a Git pattern hides no file of the base branch", (t) => {
  const { dir } = createRunner(t, CLEAN);
  const entries = readBaseEntries(dir, "HEAD", [":(glob)x/package.json", "knip.json"]);
  assert.equal(entries[0].content, null);
  assert.equal(String(entries[1].content), CLEAN["knip.json"]);
});

test("a relative cache folder is the same folder for every package", (t) => {
  const { dir } = createRunner(t, CLEAN);
  const relative = path.relative(process.cwd(), path.join(dir, "cache"));
  const cacheDir = openKnipCache({
    rootDir: dir,
    env: { AUTOMATION_SA_RESULTS_CACHE_DIR: relative },
    snapshot: createRepoSnapshot(dir, "HEAD"),
  });
  assert.equal(cacheDir, path.join(dir, "cache", "knip"));
});
