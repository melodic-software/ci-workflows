import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";

import {
  changeFixtureRepo,
  initFixtureRepo,
  writeFiles,
} from "../actions/check-static-analysis/git-fixture.mjs";
import { clonePlugins, installPackages, judgeReaders } from "./check-standards-reader.ts";
import temporaryDirectories from "./temporary-directories.cjs";

const PLUGINS = "melodic-software/claude-code-plugins";
const RUFF = ".github/actions/ruff/action.yml";
const MOVED_RUFF = ".github/actions/python.yml";
const ANALYSIS = ".github/actions/check-static-analysis/run.mjs";
const NOTES = "docs/notes.md";
const RECORD_TEST = "docs/conventions/ecosystems/ecosystem-commands.test.mjs";
const RUFF_READER = ".github/capabilities/ci-tools/run-policies.ts";
const BIOME_READER = ".github/capabilities/ci-tools/check-callers.ts";

const STANDARDS_READERS = {
  [RUFF_READER]: `
import { readFileSync } from "node:fs";
export function readRuffVersion(directory: string): string {
  const version = /default: ([0-9.]+)$/mu.exec(readFileSync(directory + "/${RUFF}", "utf8"))?.[1];
  if (!version) throw new Error("no Ruff version");
  return version;
}
`,
  [BIOME_READER]: `
const findBlocking = async () =>
  (await import(process.env.CI_WORKFLOWS_DIR + "/${ANALYSIS}")).runStaticAnalysisCheck();
export const SHARED_CHECKS = [{ name: "biome", findBlocking }];
`,
};

async function judge(
  reads: string,
  change: Readonly<Record<string, unknown>>,
  {
    readers = STANDARDS_READERS,
    installed = {},
  }: {
    readonly readers?: Readonly<Record<string, string>>;
    readonly installed?: Readonly<Record<string, string>>;
  } = {},
) {
  const { dir, git } = changeFixtureRepo({
    base: {
      [RUFF]: "runs: ruff\ndefault: 0.17.8\n",
      [ANALYSIS]: "export const runStaticAnalysisCheck = () => [];\n",
      [NOTES]: "notes\n",
    },
    ...change,
  });
  git("add", "--all");
  git("commit", "--quiet", "--message=change");
  git("clean", "--quiet", "--force", "-d");
  writeFiles(dir, installed);
  const standards = temporaryDirectories.makeTemporaryDirectory("standards-reader-test-");
  writeFiles(standards, {
    ...readers,
    [RECORD_TEST]: `
import { existsSync, readFileSync } from "node:fs";
const read = process.env.CI_WORKFLOWS_DIR + "/${reads}";
if (!existsSync(read)) throw new Error("ci-workflows has no ${reads}");
if (read.endsWith(".yml") && !readFileSync(read, "utf8").includes("ruff")) throw new Error("no ruff");
`,
  });
  const verdicts = await judgeReaders({
    root: dir,
    base: "HEAD~1",
    standards,
    plugins: path.join(standards, "plugins"),
  });
  return (reader: string) => {
    const verdict = verdicts.find(({ message }) => message.includes(`${reader} of `));
    assert.ok(verdict, `no verdict of ${reader}`);
    return verdict;
  };
}

test("a move of a file that standards reads blocks and names the file and the fix", async () => {
  const { blocks, message } = (
    await judge(RUFF, {
      rename: [
        [RUFF, MOVED_RUFF],
        [NOTES, "docs/other.md"],
      ],
    })
  )(RECORD_TEST);
  assert.equal(blocks, true);
  assert.ok(message.includes(`::${RUFF} moved to ${MOVED_RUFF}. Rule: `), message);
  assert.match(message, /Fix: keep the old file .* Not a fix: /u);
});

test("a deleted file is named when standards asks for its folder", async () => {
  const { blocks, message } = (await judge(path.dirname(RUFF), { remove: [RUFF] }))(RECORD_TEST);
  assert.equal(blocks, true);
  assert.ok(message.includes(`::${RUFF} is gone. `), message);
});

test("a changed text that standards reads blocks", async () => {
  const { blocks, message, output } = (await judge(RUFF, { edit: { [RUFF]: "runs: other\n" } }))(
    RECORD_TEST,
  );
  assert.equal(blocks, true);
  assert.match(message, /::The output above names the cause\. /u);
  assert.match(output, /no ruff/u);
});

test("the stated fix, the old file next to the new one, passes", async () => {
  const { blocks, message } = (await judge(RUFF, { edit: { [MOVED_RUFF]: "runs: ruff\n" } }))(
    RECORD_TEST,
  );
  assert.equal(blocks, false);
  assert.match(message, /passes with this change/u);
});

test("a check that already fails without the change warns and does not block", async () => {
  const { blocks, message } = (await judge("gone.yml", { rename: [[RUFF, MOVED_RUFF]] }))(
    RECORD_TEST,
  );
  assert.equal(blocks, false);
  assert.match(message, /^::warning .*also fails without this change.* Not a fix: /u);
});

test("a Ruff version that standards can no longer read blocks", async () => {
  const quoted = { edit: { [RUFF]: "runs: ruff\ndefault: '0.17.8'\n" } };
  const { blocks, message, output } = (await judge(RUFF, quoted))(RUFF_READER);
  assert.equal(blocks, true);
  assert.match(message, /^::error /u);
  assert.match(output, /no Ruff version/u);
});

test("a moved static analysis entry point blocks and is named", async () => {
  const target = ANALYSIS.replace("run.mjs", "main.mjs");
  const verdictOf = await judge(RUFF, { rename: [[ANALYSIS, target]] });
  assert.equal(verdictOf(RECORD_TEST).blocks, false);
  const { blocks, message } = verdictOf(BIOME_READER);
  assert.equal(blocks, true);
  assert.ok(message.includes(`::${ANALYSIS} moved to ${target}. Rule: `), message);
});

test("a package that only the checkout of this job has does not make the change pass", async () => {
  const change = {
    [ANALYSIS]: 'export { runStaticAnalysisCheck } from "installed-here";\n',
  };
  const installed = {
    "node_modules/installed-here/package.json": '{ "main": "index.js" }',
    "node_modules/installed-here/index.js": "exports.runStaticAnalysisCheck = () => [];\n",
  };
  const { blocks, output } = (await judge(RUFF, { edit: change }, { installed }))(BIOME_READER);
  assert.equal(blocks, true);
  assert.match(output, /Cannot find package 'installed-here'/u);
});

test("a reader that standards moved warns and names the list to correct", async () => {
  const { blocks, message } = (await judge(RUFF, { edit: { [NOTES]: "new\n" } }, { readers: {} }))(
    RUFF_READER,
  );
  assert.equal(blocks, false);
  assert.match(message, /^::warning .* correct READERS in \S+check-standards-reader\.ts\. /u);
});

const PLUGIN_FILES = ["read/a.txt", "read/deep/c.txt", "other/b.txt", "other/deep/d.py"];

function clonedFiles(t: TestContext, withInputs: string): string[] {
  const github = temporaryDirectories.makeTemporaryDirectory("standards-reader-github-");
  const { dir: plugins } = initFixtureRepo(
    Object.fromEntries(PLUGIN_FILES.map((file) => [file, `${file}\n`])),
  );
  mkdirSync(path.join(github, "melodic-software"));
  renameSync(plugins, path.join(github, `${PLUGINS}.git`));
  const { dir: standards } = initFixtureRepo({
    ".github/workflows/policy.yml": `jobs:
  policy:
    steps:
      - uses: actions/checkout@v7
        with:
          repository: ${PLUGINS}
${withInputs}`,
  });
  const settings = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.file://${github}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: "uploadpack.allowFilter",
    GIT_CONFIG_VALUE_1: "true",
  };
  const { env: before } = process;
  t.after(() => {
    process.env = before;
  });
  process.env = { ...before, ...settings };
  const clone = clonePlugins(
    standards,
    temporaryDirectories.makeTemporaryDirectory("standards-reader-clone-"),
  );
  return PLUGIN_FILES.filter((file) => existsSync(path.join(clone, file)));
}

test("the plugins clone holds the folders that standards checks out", (t) => {
  const files = clonedFiles(t, "          sparse-checkout: |\n            read\n");
  assert.deepEqual(files, ["read/a.txt", "read/deep/c.txt"]);
});

test("the plugins clone holds a folder below another one without its neighbors", (t) => {
  const files = clonedFiles(t, "          sparse-checkout: |\n            read/deep\n");
  assert.deepEqual(files, ["read/deep/c.txt"]);
});

test("the plugins clone holds the files that standards checks out by pattern", (t) => {
  const files = clonedFiles(
    t,
    "          sparse-checkout: |\n            *.py\n          sparse-checkout-cone-mode: false\n",
  );
  assert.deepEqual(files, ["other/deep/d.py"]);
});

test("the plugins clone holds every folder when standards checks out all of them", (t) => {
  assert.deepEqual(clonedFiles(t, ""), PLUGIN_FILES);
});

test("packages are installed where standards has them, and a missing folder is left out", () => {
  const standards = temporaryDirectories.makeTemporaryDirectory("standards-reader-packages-");
  const settings = { name: "standards", version: "0.0.0" };
  const lock = { ...settings, lockfileVersion: 3, requires: true, packages: { "": settings } };
  installPackages(standards);
  writeFiles(standards, {
    "distribution/package.json": JSON.stringify(settings),
    "distribution/package-lock.json": JSON.stringify(lock),
    "distribution/node_modules/stale/index.js": "",
  });
  installPackages(standards);
  assert.equal(existsSync(path.join(standards, "distribution/node_modules/stale")), false);
});
