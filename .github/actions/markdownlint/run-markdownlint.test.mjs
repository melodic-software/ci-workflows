import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { changeFixtureRepo, writeFiles } from "../check-static-analysis/git-fixture.mjs";
import { findMarkdownlintCli2Dir, parseArgs, runMarkdownlint } from "./run-markdownlint.mjs";

const mergedOverride = (filter, MD041 = false) => ({ filter, config: { MD041 }, combine: "merge" });
const CLAUDE_OVERRIDE = mergedOverride(["CLAUDE.md", "**/CLAUDE.md"]);
const STANDARDS = JSON.stringify({ config: { MD013: false }, overrides: [CLAUDE_OVERRIDE] });

function makeFakePkg(dir) {
  fs.mkdirSync(path.join(dir, "parsers"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "parsers", "jsonc-parse.mjs"),
    `export default function jsoncParse(text) {
  const stripped = text.replace(/^\\s*\\/\\/.*$/gmu, "");
  return JSON.parse(stripped);
}
`,
  );
  fs.writeFileSync(
    path.join(dir, "parsers", "yaml-parse.mjs"),
    `export default function yamlParse(text) {
  return JSON.parse(text);
}
`,
  );
  fs.writeFileSync(
    path.join(dir, "markdownlint-cli2.mjs"),
    `import fsNode from "node:fs";
import path from "node:path";

export async function main(params) {
  const fsApi = params.fs ?? fsNode;
  const rootJsonc = path.join(params.directory, ".markdownlint-cli2.jsonc");
  const rootYaml = path.join(params.directory, ".markdownlint-cli2.yaml");
  const subJsonc = path.join(params.directory, "sub", ".markdownlint-cli2.jsonc");
  let rootContent = null;
  const hasRootJsonc = await fsApi.promises.access(rootJsonc).then(() => true, () => false);
  if (hasRootJsonc) {
    rootContent = await fsApi.promises.readFile(rootJsonc, "utf8");
  } else if (fsNode.existsSync(rootYaml)) {
    rootContent = await fsApi.promises.readFile(rootYaml, "utf8");
  }
  const subContent = fsNode.existsSync(subJsonc)
    ? await fsApi.promises.readFile(subJsonc, "utf8")
    : null;
  params.logMessage(JSON.stringify({
    argv: params.argv,
    root: rootContent ? JSON.parse(rootContent) : null,
    sub: subContent ? JSON.parse(subContent) : null,
    optionsOverride: params.optionsOverride ?? null,
  }));
  return 0;
}
`,
  );
}

function makeWorkspace(files) {
  const root = makeTemporaryDirectory("markdownlint-");
  const configPath = path.join(root, "standards.jsonc");
  const cwd = path.join(root, "caller");
  fs.writeFileSync(configPath, `// comment\n${STANDARDS}`);
  writeFiles(cwd, files);
  return { configPath, cwd, mergesOverrides: true };
}

function fakeWorkspace(files) {
  const pkgDir = makeTemporaryDirectory("markdownlint-pkg-");
  makeFakePkg(pkgDir);
  return { ...makeWorkspace(files), pkgDir };
}

async function lint(options) {
  const messages = [];
  const errors = [];
  const rc = await runMarkdownlint({
    globs: ["**/*.md"],
    ...options,
    logMessage: (m) => messages.push(m),
    logError: (m) => errors.push(m),
  });
  return { rc, messages, errors };
}

test("parseArgs separates the options and the globs after --", () => {
  assert.deepEqual(parseArgs(["--config", "/tmp/std.jsonc", "--", "**/*.md", "!bad/**"]), {
    configPath: "/tmp/std.jsonc",
    mergesOverrides: false,
    baseRef: "",
    globs: ["**/*.md", "!bad/**"],
  });
  const all = ["--config", "c.jsonc", "--merge-overrides", "--base-ref", "main", "--", "--a.md"];
  assert.deepEqual(parseArgs(all), {
    configPath: "c.jsonc",
    mergesOverrides: true,
    baseRef: "main",
    globs: ["--a.md"],
  });
  assert.throws(() => parseArgs(["--", "**/*.md"]), /missing required --config/u);
});

test("findMarkdownlintCli2Dir resolves symlinked package dir and skips non-package binaries", () => {
  const tmp = makeTemporaryDirectory("ml-find-");
  const fakeBin = path.join(tmp, "shim-bin");
  const realBin = path.join(tmp, "real-bin");
  const pkgDir = path.join(tmp, "pkg");
  fs.mkdirSync(fakeBin);
  fs.mkdirSync(realBin);
  fs.mkdirSync(pkgDir);
  fs.writeFileSync(path.join(fakeBin, "markdownlint-cli2"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(pkgDir, "markdownlint-cli2.mjs"), "");
  fs.writeFileSync(path.join(pkgDir, "markdownlint-cli2-bin.mjs"), "");
  fs.symlinkSync(
    path.join(pkgDir, "markdownlint-cli2-bin.mjs"),
    path.join(realBin, "markdownlint-cli2"),
  );

  const resolved = findMarkdownlintCli2Dir({
    env: { PATH: `${fakeBin}${path.delimiter}${realBin}` },
  });
  assert.equal(resolved, fs.realpathSync(pkgDir));
});

test("appends standards overrides after root jsonc overrides without touching disk or subdirs", async () => {
  const repoOverride = mergedOverride(["docs/special.md"]);
  const nestedOverride = mergedOverride(["notes.md"]);
  const originalRoot = `// repo comment\n${JSON.stringify({ overrides: [repoOverride] })}\n`;
  const workspace = fakeWorkspace({
    ".markdownlint-cli2.jsonc": originalRoot,
    "sub/.markdownlint-cli2.jsonc": JSON.stringify({ overrides: [nestedOverride] }),
  });

  const { rc, messages } = await lint(workspace);
  assert.equal(rc, 0);
  const report = JSON.parse(messages[0]);
  assert.deepEqual(report.root.overrides, [repoOverride, CLAUDE_OVERRIDE]);
  assert.deepEqual(report.sub.overrides, [nestedOverride]);
  assert.equal(report.optionsOverride, null);
  const rootFile = path.join(workspace.cwd, ".markdownlint-cli2.jsonc");
  assert.equal(fs.readFileSync(rootFile, "utf8"), originalRoot);
});

test("leaves root config untouched when root config has no overrides", async () => {
  const { rc, messages } = await lint(
    fakeWorkspace({ ".markdownlint-cli2.jsonc": JSON.stringify({ config: { MD013: true } }) }),
  );
  assert.equal(rc, 0);
  assert.deepEqual(JSON.parse(messages[0]).root, { config: { MD013: true } });
});

test("refuses executable .markdownlint-cli2.mjs and .markdownlint-cli2.cjs configs without importing them", async () => {
  for (const fileName of [".markdownlint-cli2.mjs", ".markdownlint-cli2.cjs"]) {
    const pwned = path.join(makeTemporaryDirectory("ml-pwned-"), "pwned");
    const workspace = fakeWorkspace({
      [fileName]: fileName.endsWith(".mjs")
        ? `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pwned)}, "pwned"); export default { overrides: [] };\n`
        : `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pwned)}, "pwned"); module.exports = { overrides: [] };\n`,
    });
    await assert.rejects(() => lint(workspace), /refusing|executable|dynamic/iu);
    assert.equal(fs.existsSync(pwned), false, `${fileName} must not execute`);
  }
});

function versionFromStandards() {
  return execFileSync("bash", [fileURLToPath(new URL("version.sh", import.meta.url))], {
    encoding: "utf8",
    env: {
      ...process.env,
      RUNNER_TEMP: makeTemporaryDirectory("ml-version-"),
      GITHUB_STEP_SUMMARY: "",
    },
    timeout: 120_000,
  }).trim();
}

let pinnedPackageDir;
const pinnedMarkdownlintCli2 = () => (pinnedPackageDir ??= installPinnedMarkdownlintCli2());

function installPinnedMarkdownlintCli2() {
  const version = versionFromStandards();
  const printPackageDir = `
    import { findMarkdownlintCli2Dir } from ${JSON.stringify(new URL("run-markdownlint.mjs", import.meta.url).href)};
    process.stdout.write(findMarkdownlintCli2Dir());
  `;
  return execFileSync(
    "npx",
    [
      "--yes",
      "--ignore-scripts",
      `--package=markdownlint-cli2@${version}`,
      "--",
      "node",
      "--input-type=module",
      "--eval",
      printPackageDir,
    ],
    { cwd: os.tmpdir(), encoding: "utf8", timeout: 120_000 },
  );
}

const DEFAULT_GLOBS = workflowYaml
  .parseWorkflow(fs.readFileSync(path.join(import.meta.dirname, "action.yml"), "utf8"))
  .inputs.globs.default.split(" ");
const NO_HEADING = "Missing heading.\n";
const HEADING = "# Valid\n";

for (const [
  label,
  { config, globs = [...DEFAULT_GLOBS, "!bad/**"], baseRef = "main", folder = "", ...scenario },
  expected,
] of [
  [
    "a violation in a changed file, and not one in an unchanged file",
    { base: { "old.md": NO_HEADING }, edit: { "docs/new.md": NO_HEADING, "good.md": HEADING } },
    { files: ["docs/new.md"], scope: /only the files that this change adds or edits/u },
  ],
  [
    "a violation in a changed .markdown file",
    { base: {}, edit: { "docs/new.markdown": NO_HEADING } },
    { files: ["docs/new.markdown"], scope: /only the files/u },
  ],
  [
    "no violation in a changed file that the globs, .gitignore or a nested configuration leave out",
    {
      base: {
        ".gitignore": "/ignored.md\n",
        "vendor/.markdownlint-cli2.jsonc": '{ "config": { "default": false } }\n',
        "old.md": NO_HEADING,
      },
      edit: { "bad/a.md": NO_HEADING, "ignored.md": NO_HEADING, "vendor/a.md": NO_HEADING },
    },
    { files: [], scope: /only the files/u },
  ],
  [
    "every violation when the change edits a nested configuration",
    { base: { "old.md": NO_HEADING }, edit: { "docs/.markdownlint-cli2.jsonc": "{}\n" } },
    { files: ["old.md"], scope: /this change edits docs\/\.markdownlint-cli2\.jsonc/u },
  ],
  [
    "every violation when the change removes the root configuration",
    {
      base: {
        ".markdownlint-cli2.jsonc": '{ "config": { "default": false } }\n',
        "old.md": NO_HEADING,
      },
      remove: [".markdownlint-cli2.jsonc"],
    },
    { files: ["old.md"], scope: /this change edits \.markdownlint-cli2\.jsonc/u },
  ],
  [
    "every violation when the edited configuration has a workflow command in its path",
    {
      base: { "old.md": NO_HEADING },
      edit: { "a\n::error::b ##[error]/.markdownlint.json": "{}" },
    },
    { files: ["old.md"], scope: /edits a ::error::b ## \[error\]\/\.markdownlint\.json$/u },
  ],
  [
    "every violation when the change edits automation.json",
    { base: { "old.md": NO_HEADING }, edit: { "automation.json": "{}\n" } },
    { files: ["old.md"], scope: /this change edits automation\.json/u },
  ],
  [
    "every violation when the change renames the root configuration",
    {
      base: {
        ".markdownlint-cli2.jsonc": '{ "config": { "default": false } }\n',
        "old.md": NO_HEADING,
      },
      rename: [[".markdownlint-cli2.jsonc", "notes.txt"]],
    },
    { files: ["old.md"], scope: /this change edits \.markdownlint-cli2\.jsonc/u },
  ],
  [
    "every violation when the change edits a .gitignore",
    {
      base: { "docs/.gitignore": "old.md\n", "docs/old.md": NO_HEADING },
      edit: { "docs/.gitignore": "\n" },
    },
    { files: ["docs/old.md"], scope: /this change edits docs\/\.gitignore/u },
  ],
  [
    "no violation in a changed file that a nested .gitignore leaves out",
    { base: { "docs/.gitignore": "skip.md\n" }, edit: { "docs/skip.md": NO_HEADING } },
    { files: [], scope: /only the files/u },
  ],
  [
    "every violation when the change edits the file that the config input names",
    {
      base: { "cfg/own.markdownlint.json": '{ "default": false }\n', "old.md": NO_HEADING },
      edit: { "cfg/own.markdownlint.json": "{}\n" },
      config: "./cfg/own.markdownlint.json",
    },
    { files: ["old.md"], scope: /this change edits cfg\/own\.markdownlint\.json/u },
  ],
  [
    "every violation when the change removes the settings in a package.json",
    {
      base: {
        "package.json": '{ "markdownlint-cli2": { "config": { "default": false } } }\n',
        "old.md": NO_HEADING,
      },
      edit: { "package.json": "{}\n" },
    },
    { files: ["old.md"], scope: /this change edits package\.json/u },
  ],
  [
    "no violation in an unchanged file when the change edits a package.json without settings",
    {
      base: { "package.json": "{}\n", "old.md": NO_HEADING },
      edit: { "package.json": '{ "devDependencies": { "markdownlint-cli2": "1.0.0" } }\n' },
    },
    { files: [], scope: /only the files/u },
  ],
  [
    "every violation when a configuration extends another file",
    {
      base: {
        ".markdownlint.json": '{ "extends": "./rules/base.json" }\n',
        "rules/base.json": '{ "default": false }\n',
        "old.md": NO_HEADING,
      },
      edit: { "rules/base.json": "{}\n" },
    },
    { files: ["old.md"], scope: /because \.markdownlint\.json reads another file/u },
  ],
  [
    "every violation when a configuration is a link to another file",
    {
      base: { "rules/base.json": '{ "default": false }\n', "old.md": NO_HEADING },
      baseLinks: { ".markdownlint.json": "rules/base.json" },
      edit: { "rules/base.json": "{}\n" },
    },
    { files: ["old.md"], scope: /because \.markdownlint\.json reads another file/u },
  ],
  [
    "no violation in an unchanged file that a glob names, and one in a changed file",
    {
      base: { "old.md": NO_HEADING, "edited.md": HEADING },
      edit: { "edited.md": NO_HEADING },
      globs: ["old.md", "edited.md"],
    },
    { files: ["edited.md"], scope: /only the files/u },
  ],
  [
    "no violation behind an unchanged link",
    {
      base: { "old.txt": NO_HEADING },
      baseLinks: { "link.md": "old.txt" },
      edit: { "a.md": HEADING },
      globs: ["**/*.md", "link.md"],
    },
    { files: [], scope: /only the files/u },
  ],
  [
    "every violation when a file name has a backslash",
    { base: { "old.md": NO_HEADING, "a\\b/notes.txt": "x\n" } },
    { files: ["old.md"], scope: /a file name with a backslash/u },
  ],
  [
    "every violation when the base branch is missing",
    { base: { "old.md": NO_HEADING }, baseRef: "missing" },
    { files: ["old.md"], scope: /every file, because the base branch missing is not in this/u },
  ],
  [
    "every violation on a run without a base branch",
    { base: { "old.md": NO_HEADING }, baseRef: "" },
    { files: ["old.md"], scope: /^$/u },
  ],
  [
    "every violation in a folder below the root of the repository",
    { base: { "project/old.md": NO_HEADING }, folder: "project" },
    { files: ["old.md"], scope: /not the root of a git repository/u },
  ],
]) {
  test(`the pinned markdownlint-cli2 reports ${label}`, async () => {
    const pkgDir = pinnedMarkdownlintCli2();
    const { dir, git } = changeFixtureRepo({
      ...scenario,
      base: { "README.md": HEADING, ...scenario.base },
    });
    git("add", "-A", "--force");
    const standardsConfig = path.join(makeTemporaryDirectory("ml-scope-"), "standards.jsonc");
    fs.writeFileSync(standardsConfig, '{ "gitignore": true }\n');

    const { rc, messages, errors } = await lint({
      configPath: config ?? standardsConfig,
      globs,
      baseRef,
      cwd: path.join(dir, folder),
      pkgDir,
    });
    assert.deepEqual(
      errors.map((line) => line.replace(/:.*$/su, "")),
      expected.files,
    );
    assert.equal(rc, expected.files.length === 0 ? 0 : 1);
    assert.match(messages.filter((m) => m.startsWith("markdownlint:")).join("\n"), expected.scope);
  });
}

test("the markdownlint-cli2 version standards pins preserves standards overrides behind repo overrides", async () => {
  const repoOverride = mergedOverride(["docs/other.md"]);
  const workspace = {
    ...makeWorkspace({
      ".markdownlint-cli2.jsonc": JSON.stringify({ overrides: [repoOverride] }),
      "CLAUDE.md": "@AGENTS.md\n",
      "nested/CLAUDE.md": "@AGENTS.md\n",
      "docs/other.md": "No heading.\n",
      "README.md": HEADING,
    }),
    pkgDir: pinnedMarkdownlintCli2(),
  };
  const valid = await lint(workspace);
  assert.equal(valid.rc, 0, valid.errors.join("\n"));

  writeFiles(workspace.cwd, { "README.md": NO_HEADING });
  const invalid = await lint(workspace);
  assert.equal(invalid.rc, 1);
  assert.match(invalid.errors.join("\n"), /README\.md:1.*MD041/u);
  assert.doesNotMatch(invalid.errors.join("\n"), /CLAUDE\.md/u);

  writeFiles(workspace.cwd, {
    "README.md": HEADING,
    ".markdownlint-cli2.jsonc": JSON.stringify({
      overrides: [mergedOverride(["CLAUDE.md"], true), repoOverride],
    }),
  });
  const overridden = await lint(workspace);
  assert.equal(overridden.rc, 1);
  assert.match(overridden.errors.join("\n"), /^CLAUDE\.md:1.*MD041/mu);
  assert.doesNotMatch(overridden.errors.join("\n"), /nested\/CLAUDE\.md/u);
});
