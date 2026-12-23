import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const UNFORMATTED = "x=1\n";
const UNUSED_IMPORT = "import os\n";
const WRONG_TYPE = 'x: int = "a"\n';
const DEBUGGER = "debugger;\n";
const STYLE_FREE = {
  root: true,
  formatter: { enabled: false },
  assist: { enabled: false },
};
const biomeConfig = (settings) =>
  JSON.stringify({ ...STYLE_FREE, ...settings });
const LINTER_OFF = { linter: { enabled: false } };

function change(t, { base, edit, remove = [], rename = [] }) {
  const { dir, gitEnv } = initFixtureRepo({ "README.md": "x\n", ...base });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  for (const file of remove) fs.rmSync(path.join(dir, file));
  for (const [from, to] of rename) git("mv", from, to);
  writeFiles(dir, edit ?? {});
  git("add", "-A");
  const mergeAlone = () => git("commit", "-q", "-m", "merged alone");
  return { dir, git, env: gitEnv, mergeAlone };
}

const check = ({ dir, env }, options) =>
  runStaticAnalysisCheck({
    rootDir: dir,
    baseRef: "HEAD",
    mode: "auto",
    env,
    ...options,
  });

const HIDES_OWN_FINDING = [
  {
    tool: "ruff",
    how: "adds a ruff.toml that ignores every rule",
    edit: {
      "ruff.toml": '[lint]\nignore = ["ALL"]\n[format]\nexclude = ["*.py"]\n',
      "a.py": UNUSED_IMPORT,
    },
    found: ["a.py", "F401"],
  },
  {
    tool: "ruff",
    how: "excludes its file from the formatter",
    base: { "ruff.toml": "line-length = 88\n" },
    edit: {
      "ruff.toml": 'line-length = 88\n[format]\nexclude = ["*.py"]\n',
      "a.py": UNFORMATTED,
    },
    found: ["a.py", "format"],
  },
  {
    tool: "ruff",
    how: "edits a file that ruff.toml extends",
    base: {
      "ruff.toml": 'extend = "shared/lint.cfg"\n',
      "shared/lint.cfg": 'extend = "../more.cfg"\n',
      "more.cfg": '[lint]\nselect = ["F"]\n',
    },
    edit: { "more.cfg": '[lint]\nselect = ["E"]\n', "a.py": UNUSED_IMPORT },
    found: ["a.py", "F401"],
  },
  {
    tool: "vulture",
    how: "ignores the unused name in pyproject.toml",
    edit: {
      "pyproject.toml": '[tool.vulture]\nignore_names = ["os"]\n',
      "a.py": UNUSED_IMPORT,
    },
    found: ["a.py", "unused-import"],
  },
  {
    tool: "ty",
    how: "adds a ty.toml that excludes its file",
    edit: {
      "ty.toml": '[src]\nexclude = ["*.py"]\n',
      "a.py": WRONG_TYPE,
    },
    found: ["a.py", "invalid-assignment"],
  },
  {
    tool: "ty",
    how: "turns the rule off in pyproject.toml",
    edit: {
      "pyproject.toml": '[tool.ty.rules]\nall = "ignore"\n',
      "a.py": WRONG_TYPE,
    },
    found: ["a.py", "invalid-assignment"],
  },
  ...["tombi.toml", ".tombi.toml", ".config/tombi.toml"].map((file) => ({
    tool: "tombi",
    how: `adds a ${file} that excludes its file`,
    edit: { [file]: '[files]\nexclude = ["bad.toml"]\n', "bad.toml": "a =\n" },
    found: ["bad.toml", "syntax/expected-value"],
  })),
  {
    tool: "biome",
    how: "turns the linter off",
    base: { "biome.json": biomeConfig({}) },
    edit: { "biome.json": biomeConfig(LINTER_OFF), "a.ts": DEBUGGER },
    found: ["a.ts", "lint/suspicious/noDebugger"],
  },
  {
    tool: "biome",
    how: "leaves its file out of files.includes",
    base: { "biome.json": biomeConfig({}) },
    edit: {
      "biome.json": biomeConfig({ files: { includes: ["**", "!**/*.ts"] } }),
      "a.ts": DEBUGGER,
    },
    found: ["a.ts", "lint/suspicious/noDebugger"],
  },
  {
    tool: "biome",
    how: "edits a file that biome.json extends",
    base: {
      "biome.json": biomeConfig({ extends: ["./config/shared.json"] }),
      "config/shared.json": "{}",
    },
    edit: {
      "config/shared.json": JSON.stringify(LINTER_OFF),
      "a.ts": DEBUGGER,
    },
    found: ["a.ts", "lint/suspicious/noDebugger"],
  },
  {
    tool: "biome",
    how: "renames biome.json and adds one that is off",
    base: { "biome.json": biomeConfig({}) },
    rename: [["biome.json", "old.json"]],
    edit: { "biome.jsonc": biomeConfig(LINTER_OFF), "a.ts": DEBUGGER },
    found: ["a.ts", "lint/suspicious/noDebugger"],
  },
  {
    tool: "biome",
    how: "names its file in the .gitignore that biome reads",
    base: {
      "biome.json": biomeConfig({
        vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
      }),
      "a.ts": "export {};\n",
    },
    edit: { ".gitignore": "/a.ts\n", "a.ts": DEBUGGER },
    found: ["a.ts", "lint/suspicious/noDebugger"],
  },
];

for (const { tool, how, found, ...files } of HIDES_OWN_FINDING) {
  for (const mode of ["auto", "enforcing"]) {
    test(`${tool} ${mode} mode blocks a finding in a change that ${how}`, (t) => {
      const repository = change(t, files);
      const contentOf = () =>
        execFileSync("git", ["status", "--porcelain"], {
          cwd: repository.dir,
          encoding: "utf8",
        });
      const before = contentOf();
      const result = check(repository, { tool, mode });
      assert.equal(result.ok, false);
      assert.ok(
        result.blockingFindings.some(
          ({ file, code }) => file === found[0] && code === found[1],
        ),
        JSON.stringify(result.blockingFindings),
      );
      assert.equal(contentOf(), before, "the content of the change is back");
    });
  }
}

const excludeOnly = (tool, glob) =>
  JSON.stringify({
    checks: {
      staticAnalysis: {
        tools: { [tool]: { exclude: [{ glob, reason: "quoted source" }] } },
      },
    },
  });
const EXCLUDED_FROM_FORMAT = '[format]\nexclude = ["quoted/**"]\n';

const LEGITIMATE = [
  {
    tool: "ruff",
    how: "turns a rule on and corrects the code",
    base: {
      "ruff.toml": '[lint]\nselect = ["F"]\n',
      "a.py": "def f(x=[]):\n    return x\n",
    },
    edit: {
      "ruff.toml": '[lint]\nselect = ["F", "B"]\n',
      "a.py": "def f(x=()):\n    return x\n",
    },
  },
  {
    tool: "ruff",
    how: "turns a rule on and ignores it for one line",
    base: { "ruff.toml": '[lint]\nselect = ["RUF100"]\n', "a.py": "l = 1\n" },
    edit: {
      "ruff.toml": '[lint]\nselect = ["RUF100", "E741"]\n',
      "a.py": "l = 1  # noqa: E741\n",
    },
  },
  {
    tool: "ruff",
    how: "raises the Python version and uses its syntax",
    base: { "ruff.toml": 'target-version = "py311"\n', "a.py": "x = 1\n" },
    edit: {
      "ruff.toml": 'target-version = "py312"\n',
      "a.py": "type X = int\n",
    },
  },
  {
    tool: "ruff",
    how: "moves an exclusion from ruff.toml to automation.json",
    base: {
      "ruff.toml": EXCLUDED_FROM_FORMAT,
      "quoted/a.py": UNFORMATTED,
      "kept.py": "x = 1\n",
    },
    edit: {
      "ruff.toml": "",
      "automation.json": excludeOnly("ruff", "quoted/**"),
    },
  },
  {
    tool: "ruff",
    how: "moves an exclusion from automation.json to ruff.toml",
    base: {
      "automation.json": excludeOnly("ruff", "quoted/**"),
      "quoted/a.py": UNFORMATTED,
    },
    edit: { "ruff.toml": EXCLUDED_FROM_FORMAT, "automation.json": "{}" },
  },
  {
    tool: "biome",
    how: "turns a rule on and ignores it for one line",
    base: { "biome.json": biomeConfig({}), "a.ts": "export const a = 1;\n" },
    edit: {
      "biome.json": biomeConfig({
        linter: { rules: { style: { useNamingConvention: "error" } } },
      }),
      "a.ts":
        "// biome-ignore lint/style/useNamingConvention: read by name\nexport const A_b = 1;\n",
    },
  },
  {
    tool: "biome",
    how: "corrects a configuration that biome cannot read",
    base: { "biome.json": '{"root": 5}', "a.ts": "export {};\n" },
    edit: { "biome.json": biomeConfig({}) },
  },
  {
    tool: "ty",
    how: "turns a rule on and ignores it for one line",
    base: {
      "ty.toml": '[rules]\ninvalid-assignment = "ignore"\n',
      "a.py": WRONG_TYPE,
    },
    edit: {
      "ty.toml": "",
      "a.py": 'x: int = "a"  # ty: ignore[invalid-assignment]\n',
    },
  },
  {
    tool: "tombi",
    how: "deletes an exclusion and corrects the file",
    base: {
      "tombi.toml": '[files]\nexclude = ["bad.toml"]\n',
      "bad.toml": "a =\n",
    },
    edit: { "bad.toml": "a = 1\n" },
    remove: ["tombi.toml"],
  },
  {
    tool: "vulture",
    how: "drops an ignored name and the code it covered",
    base: {
      "pyproject.toml": '[tool.vulture]\nignore_names = ["os"]\n',
      "a.py": UNUSED_IMPORT,
    },
    edit: { "pyproject.toml": "[tool.vulture]\n", "a.py": "x = 1\n" },
  },
];

for (const { tool, how, ...files } of LEGITIMATE) {
  for (const mode of ["auto", "enforcing"]) {
    test(`${tool} ${mode} mode passes a change that ${how}`, (t) => {
      const result = check(change(t, files), { tool, mode });
      assert.deepEqual(result.blockingFindings, []);
      assert.equal(result.ok, true);
      assert.equal(result.skipped, false);
    });
  }
}

test("ruff is skipped for a change that deletes the last Python file and its configuration", (t) => {
  const repository = change(t, {
    base: { "ruff.toml": "", "a.py": UNUSED_IMPORT },
    remove: ["ruff.toml", "a.py"],
  });
  const result = check(repository, { tool: "ruff" });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
});

test("an exclusion that a change adds to automation.json does not cover the finding it hides", (t) => {
  const repository = change(t, {
    edit: {
      "ruff.toml": "",
      "automation.json": excludeOnly("ruff", "a.py"),
      "a.py": UNUSED_IMPORT,
    },
  });
  const result = check(repository, { tool: "ruff", mode: "enforcing" });
  assert.deepEqual(
    result.blockingFindings.map(({ file, code }) => [file, code]),
    [["a.py", "F401"]],
  );
});

test("following the message clears the check: the edit of the configuration merges alone, then the code", (t) => {
  const vendored = { "vendored/a.py": UNFORMATTED };
  const config = { "ruff.toml": '[format]\nexclude = ["vendored/**"]\n' };
  const together = change(t, { edit: { ...config, ...vendored } });
  const blocked = check(together, { tool: "ruff", mode: "enforcing" });
  assert.equal(blocked.ok, false);
  assert.match(
    blocked.blockingFindings[0].message,
    /\(with ruff\.toml as on HEAD\)$/u,
  );
  assert.match(
    blocked.remedy.join("\n"),
    /Blocked: this change edits ruff\.toml.*Fix: .*Not a fix: .*merge the edit of ruff\.toml alone first/su,
  );

  const alone = change(t, { edit: config });
  assert.equal(check(alone, { tool: "ruff", mode: "enforcing" }).ok, true);
  alone.mergeAlone();
  writeFiles(alone.dir, vendored);
  alone.git("add", "-A");
  assert.equal(check(alone, { tool: "ruff", mode: "enforcing" }).ok, true);
});

test("following the message clears two styles that contradict each other: off first, then the new one", (t) => {
  const style = (settings) => ({
    "biome.json": JSON.stringify({
      assist: { enabled: false },
      json: { formatter: { enabled: false } },
      ...settings,
    }),
  });
  const spaces = style({ formatter: { indentStyle: "space" } });
  const code = (indent) => ({
    "a.ts": `export function f() {\n${indent}return 1;\n}\n`,
  });
  const repository = change(t, {
    base: { ...style({}), ...code("\t") },
    edit: { ...spaces, ...code("  ") },
  });
  const passes = () =>
    check(repository, { tool: "biome", mode: "enforcing" }).ok;
  assert.equal(passes(), false);

  repository.git("reset", "-q", "--hard");
  writeFiles(repository.dir, style({ formatter: { enabled: false } }));
  repository.git("add", "-A");
  assert.equal(passes(), true);
  repository.mergeAlone();
  writeFiles(repository.dir, { ...spaces, ...code("  ") });
  repository.git("add", "-A");
  assert.equal(passes(), true);
});

test("a configuration that the change replaces with a link is judged as the base branch has it, and the link comes back", (t) => {
  const repository = change(t, {
    base: { "ruff.toml": "line-length = 88\n" },
    edit: {
      "off.txt": '[lint]\nignore = ["ALL"]\n',
      "a.py": UNUSED_IMPORT,
    },
    remove: ["ruff.toml"],
  });
  const config = path.join(repository.dir, "ruff.toml");
  fs.symlinkSync("off.txt", config);
  repository.git("add", "-A");
  const result = check(repository, { tool: "ruff" });
  assert.equal(result.ok, false);
  assert.equal(fs.readlinkSync(config), "off.txt");
});

test("a change that lowers the ceiling is held to the base branch's own ceiling under its configuration", (t) => {
  const ceiling = (maxFindings) =>
    JSON.stringify({ tools: { ruff: { maxFindings } } });
  const RATCHETS = ".github/static-analysis-ratchets.json";
  const repository = change(t, {
    base: {
      [RATCHETS]: ceiling(1),
      "ruff.toml": "",
      "old.py": UNUSED_IMPORT,
    },
    edit: {
      [RATCHETS]: ceiling(0),
      "ruff.toml": '[lint.per-file-ignores]\n"old.py" = ["F401"]\n',
    },
  });
  assert.equal(check(repository, { tool: "ruff" }).ok, true);
});

const OPTION_LIKE_NAMES = [
  { tool: "ruff", name: "--config=other.py", bad: UNUSED_IMPORT },
  { tool: "vulture", name: "--exclude=bad.py", bad: UNUSED_IMPORT },
  { tool: "ty", name: "--exclude=bad.py", bad: WRONG_TYPE },
  { tool: "tombi", name: "--quiet.toml", bad: "a =\n" },
  { tool: "biome", name: "--only=x.ts", bad: DEBUGGER },
  { tool: "yamllint", name: "-dignore: '*.yaml'.yaml", bad: "a:   b\n" },
];

for (const { tool, name, bad } of OPTION_LIKE_NAMES) {
  test(`${tool} reads a file named like an option as a file`, (t) => {
    const other = `bad${path.extname(name)}`;
    const repository = change(t, { edit: { [name]: bad, [other]: bad } });
    const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-named-"));
    t.after(() => fs.rmSync(standardsDir, { recursive: true, force: true }));
    writeFiles(standardsDir, { ".yamllint.yaml": "extends: default\n" });
    const result = check(repository, { tool, standardsDir });
    assert.deepEqual(
      [...new Set(result.blockingFindings.map(({ file }) => file))].sort(),
      [name, other].sort(),
    );
  });
}
