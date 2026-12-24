import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { createRepoSnapshot } from "./tools/git-snapshots.mjs";
import { checkKnip } from "./tools/knip.mjs";
import { listPackageRoots } from "./tools/knip-packages.mjs";

const packageWithUnusedExport = (folder, manifest = {}) => ({
  [`${folder}/package.json`]: JSON.stringify({
    name: path.posix.basename(folder),
    type: "module",
    main: "main.mjs",
    ...manifest,
  }),
  [`${folder}/main.mjs`]: 'import { used } from "./lib.mjs";\nexport const out = used;\n',
  [`${folder}/lib.mjs`]: "export const used = 1;\nexport const planted = 2;\n",
});

function openRepo(t, files) {
  const { dir, gitEnv } = initFixtureRepo(files);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  const check = (options = {}) => {
    git("add", "-A");
    const logs = [];
    const result = checkKnip({
      rootDir: dir,
      env: gitEnv,
      mode: "enforcing",
      snapshot: createRepoSnapshot(dir, "HEAD"),
      log: (line) => logs.push(line),
      ...options,
    });
    return { result, logs };
  };
  return { dir, git, check };
}

const locate = (list) => list.map(({ file, code }) => `${file} ${code}`).sort();

test("a root that lists a package as a workspace reports each finding of it once", (t) => {
  const files = packageWithUnusedExport("packages/a", { scripts: { test: "node main.mjs" } });
  const manifest = { name: "root", type: "module" };
  const listedInNpm = { ...manifest, workspaces: ["./packages/*/"] };
  const listedInKnip = { ...manifest, knip: { workspaces: { ".": {}, "packages/*": {} } } };
  for (const root of [listedInNpm, listedInKnip]) {
    const { dir, check } = openRepo(t, { ...files, "package.json": JSON.stringify(root) });
    assert.deepEqual(listPackageRoots(dir, createRepoSnapshot(dir, "HEAD").repoFiles), ["."]);
    assert.deepEqual(locate(check().result.blockingFindings), ["packages/a/lib.mjs exports"]);
  }
});

test("separate nested packages are each checked, and a vendored one is not", (t) => {
  const { check } = openRepo(t, {
    ...packageWithUnusedExport("one"),
    ...packageWithUnusedExport("deep/two"),
    ...packageWithUnusedExport("src/vendor/three"),
    "scripts/loose.mjs": "export const loose = 1;\n",
  });
  const { result, logs } = check();
  assert.deepEqual(locate(result.blockingFindings), [
    "deep/two/lib.mjs exports",
    "one/lib.mjs exports",
  ]);
  assert.match(
    logs.join("\n"),
    /belong to no package\.json: scripts\/loose\.mjs\. To check them, /u,
  );
});

test("JavaScript without a package is a visible skip that says how to get it checked", (t) => {
  const { result } = openRepo(t, { "scripts/loose.mjs": "export const loose = 1;\n" }).check();
  assert.equal(result.skipped, true);
  assert.match(
    result.report.summary,
    /^No package\.json covers .*\(scripts\/loose\.mjs\)\. To check them, add a package\.json/u,
  );
  const withoutCode = openRepo(t, { "README.md": "text\n" }).check();
  assert.equal(withoutCode.result.report.summary, "No JavaScript or TypeScript files found");
});

test("a package.json that only sets the module type stays part of the package around it", (t) => {
  const { dir } = openRepo(t, {
    "package.json": JSON.stringify({ name: "root", main: "index.mjs" }),
    "index.mjs": "export const out = 1;\n",
    "tools/package.json": JSON.stringify({ private: true, type: "module" }),
    "tools/run.mjs": "export const run = 1;\n",
  });
  assert.deepEqual(listPackageRoots(dir, createRepoSnapshot(dir, "HEAD").repoFiles), ["."]);
});

test("a nested package uses its own knip field, else the configuration of the nearest folder above", (t) => {
  const unusedFile = { "one/old/dead.mjs": "export const dead = 1;\n" };
  const own = openRepo(t, {
    ...packageWithUnusedExport("one", { knip: { ignore: ["old/**", "lib.mjs"] } }),
    ...unusedFile,
  });
  assert.deepEqual(own.check().result.blockingFindings, []);
  for (const above of [
    { "knip.json": '{ "ignore": ["old/**"] /* legacy */ }' },
    { "package.json": JSON.stringify({ name: "root", knip: { ignore: ["old/**"] } }) },
  ]) {
    const { check } = openRepo(t, { ...packageWithUnusedExport("one"), ...unusedFile, ...above });
    assert.deepEqual(locate(check({ mode: "auto" }).result.advisoryFindings), [
      "one/lib.mjs exports",
    ]);
  }
});

test("a change can't loosen the configuration that a nested package uses", (t) => {
  const { "one/lib.mjs": planted, ...files } = packageWithUnusedExport("one");
  for (const config of ["one/knip.json", "knip.json"]) {
    const { dir, check } = openRepo(t, {
      ...files,
      "one/lib.mjs": "export const used = 1;\n",
      [config]: "{}",
    });
    writeFiles(dir, { "one/lib.mjs": planted, [config]: '{ "ignore": ["lib.mjs"] }' });
    for (const mode of ["auto", "enforcing"]) {
      const { blockingFindings } = check({ mode }).result;
      assert.deepEqual(locate(blockingFindings), ["one/lib.mjs exports"]);
      assert.ok(blockingFindings[0].message.endsWith(`(with ${config} as on HEAD)`));
    }
  }
});

test("listing a nested package under workspaces, as its finding says, clears what outside code uses", (t) => {
  const settings = { entry: ["index.mjs"], project: ["*.mjs"] };
  const { dir, git, check } = openRepo(t, {
    ...packageWithUnusedExport("one"),
    "package.json": JSON.stringify({ name: "root", type: "module" }),
    "knip.json": JSON.stringify(settings),
    "index.mjs": 'import { planted } from "./one/lib.mjs";\nexport const out = planted;\n',
  });
  const [finding] = check().result.blockingFindings;
  assert.match(
    finding.message,
    /list "\." and "one" under "workspaces" of the knip configuration in the repository root/u,
  );
  writeFiles(dir, { "knip.json": JSON.stringify({ workspaces: { ".": settings, one: {} } }) });
  assert.deepEqual(check().result.blockingFindings, []);
  git("commit", "-q", "-am", "list the workspace");
  assert.deepEqual(check().result.blockingFindings, []);
});

test("a package.json that knip skips as invalid fails, and a change that corrects it passes", (t) => {
  const broken = '{ "name": "a", }';
  const { dir, check } = openRepo(t, {
    "package.json": JSON.stringify({ name: "root", workspaces: ["a"], knip: {} }),
    "index.js": "",
    "a/package.json": broken,
    "a/index.js": "",
  });
  assert.throws(check, /knip left a package out: .*a\/package\.json .*Fix: correct that/su);
  writeFiles(dir, { "a/package.json": '{ "name": "a" }' });
  assert.equal(check({ mode: "auto" }).result.ok, true);
  writeFiles(dir, { "package.json": broken });
  assert.throws(check, /^Error: package\.json is not valid JSON \(.*\)\. Fix: correct it\./u);
});
