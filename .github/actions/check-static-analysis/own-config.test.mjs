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
const biomeConfig = (settings) => JSON.stringify({ ...STYLE_FREE, ...settings });
const LINTER_OFF = { linter: { enabled: false } };

function change(t, { base, baseLinks = {}, edit, remove = [], rename = [], links = {} }) {
  const { dir, gitEnv } = initFixtureRepo({ "README.md": "x\n", ...base });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  for (const [link, target] of Object.entries(baseLinks)) {
    fs.mkdirSync(path.dirname(path.join(dir, link)), { recursive: true });
    fs.symlinkSync(target, path.join(dir, link));
    git("add", link);
    git("commit", "-q", "-m", `link ${link}`);
  }
  for (const file of remove) fs.rmSync(path.join(dir, file));
  for (const [from, to] of rename) git("mv", from, to);
  writeFiles(dir, edit ?? {});
  for (const [link, target] of Object.entries(links)) {
    fs.rmSync(path.join(dir, link), { recursive: true, force: true });
    fs.symlinkSync(target, path.join(dir, link));
  }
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
    tool: "ruff",
    how: "edits a file that pyproject.toml extends with a dotted key",
    base: {
      "pyproject.toml": '[tool]\nruff.extend = "shared.cfg"\n',
      "shared.cfg": '[lint]\nselect = ["F"]\n',
    },
    edit: { "shared.cfg": '[lint]\nselect = ["E"]\n', "a.py": UNUSED_IMPORT },
    found: ["a.py", "F401"],
  },
  {
    tool: "ruff",
    how: "edits the file that ruff.toml links to",
    base: { "shared/lint.cfg": '[lint]\nselect = ["F"]\n' },
    baseLinks: { "ruff.toml": "shared/lint.cfg" },
    edit: {
      "shared/lint.cfg": '[lint]\nselect = ["E"]\n',
      "a.py": UNUSED_IMPORT,
    },
    found: ["a.py", "F401"],
  },
  {
    tool: "ruff",
    how: "edits a file that ruff.toml extends through a linked folder",
    base: {
      "ruff.toml": 'extend = "conf/python/lint.cfg"\n',
      "shared/python/lint.cfg": '[lint]\nselect = ["F"]\n',
    },
    baseLinks: { conf: "shared" },
    edit: {
      "shared/python/lint.cfg": '[lint]\nselect = ["E"]\n',
      "a.py": UNUSED_IMPORT,
    },
    found: ["a.py", "F401"],
  },
  {
    tool: "ruff",
    how: "points the linked folder that ruff.toml extends elsewhere",
    base: {
      "ruff.toml": 'extend = "conf/lint.cfg"\n',
      "strict/lint.cfg": '[lint]\nselect = ["F"]\n',
      "loose/lint.cfg": '[lint]\nselect = ["E"]\n',
    },
    baseLinks: { conf: "strict" },
    links: { conf: "loose" },
    edit: { "a.py": UNUSED_IMPORT },
    found: ["a.py", "F401"],
  },
  {
    tool: "ruff",
    how: "ignores a rule that the base branch breaks elsewhere",
    base: { "ruff.toml": '[lint]\nselect = ["F"]\n', "old.py": UNUSED_IMPORT },
    edit: {
      "ruff.toml": '[lint]\nselect = ["E"]\n',
      "a.py": UNUSED_IMPORT,
    },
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
    tool: "tombi",
    how: "adds a pyproject.toml that excludes itself",
    edit: {
      "pyproject.toml":
        '[project]\nname = 1\nversion = "1"\n[tool.tombi.files]\nexclude = ["pyproject.toml"]\n',
    },
    found: ["pyproject.toml", "jsonschema/type-mismatch"],
  },
  {
    tool: "tombi",
    how: "edits a tombi.toml that already excludes itself",
    base: { "tombi.toml": '[files]\nexclude = ["tombi.toml"]\n' },
    edit: {
      "tombi.toml":
        '[lint.rules]\nkey-empty = "error"\n[files]\nexclude = ["tombi.toml"]\n[lint]\n',
    },
    found: ["tombi.toml", "discouraged/tables-out-of-order"],
  },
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
    how: "edits a file that biome.jsonc extends after a comment with a bracket",
    base: {
      "biome.jsonc": `{
        "root": true,
        "formatter": { "enabled": false },
        "assist": { "enabled": false },
        "extends": [
          // see [the notes]
          "./config/shared.json",
        ],
      }`,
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
    how: "edits a workspace package that biome.json extends",
    base: {
      "biome.json": biomeConfig({ extends: ["@o/cfg/biome"] }),
      "package.json": JSON.stringify({ name: "root", workspaces: ["cfg"] }),
      "cfg/package.json": JSON.stringify({
        name: "@o/cfg",
        exports: { "./biome": "./rules.json" },
      }),
      "cfg/rules.json": "{}",
    },
    baseLinks: { "node_modules/@o/cfg": "../../cfg" },
    edit: {
      "cfg/rules.json": JSON.stringify(LINTER_OFF),
      "a.ts": DEBUGGER,
    },
    found: ["a.ts", "lint/suspicious/noDebugger"],
  },
  {
    tool: "biome",
    how: "edits a file that biome.json extends through a linked folder",
    base: {
      "biome.json": biomeConfig({ extends: ["./conf/rules.json"] }),
      "shared/rules.json": "{}",
    },
    baseLinks: { conf: "shared" },
    edit: {
      "shared/rules.json": JSON.stringify(LINTER_OFF),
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
        result.blockingFindings.some(({ file, code }) => file === found[0] && code === found[1]),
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
const toolSwitch = (tool, enabled) =>
  JSON.stringify({
    checks: { staticAnalysis: { tools: { [tool]: { enabled } } } },
  });
const OLD_TOML = { "old.toml": "a = 1\n" };
const PROJECT = '[project]\nname = "x"\nversion = "1.0.0"\n';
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
    tool: "ruff",
    how: "turns off a rule that the base branch breaks",
    base: { "ruff.toml": '[lint]\nselect = ["F"]\n', "a.py": UNUSED_IMPORT },
    edit: { "ruff.toml": '[lint]\nselect = ["E"]\n' },
  },
  {
    tool: "ruff",
    how: "leaves the link and the outside file of the configuration alone",
    base: {
      "shared.cfg": 'extend = "../../outside.toml"\n',
      "a.py": "x = 1\n",
      "ruff.toml": "",
    },
    baseLinks: { ".ruff.toml": "shared.cfg" },
    edit: { "a.py": "x = 2\n" },
  },
  {
    tool: "ruff",
    how: "leaves an extended path alone that runs through a link to itself",
    base: {
      "ruff.toml": "",
      "old/ruff.toml": 'extend = "../loop/lint.cfg"\n',
      "a.py": "x = 1\n",
    },
    baseLinks: { loop: "loop/deeper" },
    edit: { "a.py": "x = 2\n" },
  },
  {
    tool: "ruff",
    how: "puts a file in the place of a linked configuration",
    base: { "shared.cfg": "line-length = 88\n", "a.py": "x = 1\n" },
    baseLinks: { "ruff.toml": "shared.cfg" },
    remove: ["ruff.toml"],
    edit: { "ruff.toml": "line-length = 88\n" },
  },
  {
    tool: "ruff",
    how: "turns ruff on together with its configuration",
    base: {
      "automation.json": toolSwitch("ruff", false),
      "a.py": UNUSED_IMPORT,
    },
    edit: {
      "automation.json": toolSwitch("ruff", true),
      "ruff.toml": '[lint]\nselect = ["E"]\n',
      "b.py": UNUSED_IMPORT,
    },
  },
  {
    tool: "ty",
    how: "raises the Python version and uses its library",
    base: { "pyproject.toml": `${PROJECT}requires-python = ">=3.11"\n` },
    edit: {
      "pyproject.toml": `${PROJECT}requires-python = ">=3.12"\n`,
      "a.py": "from typing import override as override\n",
    },
  },
  {
    tool: "tombi",
    how: "adds a pyproject.toml without findings",
    base: OLD_TOML,
    edit: { "pyproject.toml": PROJECT },
  },
  {
    tool: "tombi",
    how: "adds a tombi.toml without findings",
    base: OLD_TOML,
    edit: { "tombi.toml": "[format.rules]\nline-width = 88\n" },
  },
  {
    tool: "tombi",
    how: "renames tombi.toml",
    base: { ...OLD_TOML, "tombi.toml": "[format.rules]\nline-width = 88\n" },
    rename: [["tombi.toml", ".tombi.toml"]],
  },
  {
    tool: "tombi",
    how: "corrects a finding in the configuration itself",
    base: { "tombi.toml": "no-such-key = 1\n" },
    edit: { "tombi.toml": "" },
  },
  {
    tool: "biome",
    how: "leaves a nested configuration that extends the root one alone",
    base: {
      "biome.json": biomeConfig({}),
      "pkg/biome.json": '{ "root": false, "extends": "//" }\n',
      "pkg/a/a.ts": "export {};\n",
    },
    edit: { "pkg/a/a.ts": "export const a = 1;\n" },
  },
  {
    tool: "ruff",
    how: "turns off a rule that the base branch breaks and puts a link in the place of a folder",
    base: {
      "ruff.toml": '[lint]\nselect = ["F"]\n',
      "a.py": UNUSED_IMPORT,
      "old/notes.txt": "x\n",
      "new/notes.txt": "x\n",
    },
    remove: ["old/notes.txt"],
    edit: { "ruff.toml": '[lint]\nselect = ["E"]\n' },
    links: { old: "new" },
  },
  {
    tool: "biome",
    how: "formats biome.json itself",
    base: { "biome.json": '{"root":true}', "a.ts": "export {};\n" },
    edit: { "biome.json": '{ "root": true }\n' },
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
  assert.match(blocked.blockingFindings[0].message, /\(with ruff\.toml as on HEAD\)$/u);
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
  const passes = () => check(repository, { tool: "biome", mode: "enforcing" }).ok;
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

test("a folder that the change puts in the place of a linked configuration folder is judged as the base branch has it, and comes back whole", (t) => {
  const repository = change(t, {
    base: {
      "ruff.toml": 'extend = "conf/lint.cfg"\n',
      "shared/lint.cfg": '[lint]\nselect = ["F"]\n',
    },
    baseLinks: { conf: "shared" },
    remove: ["conf"],
    edit: {
      "conf/lint.cfg": '[lint]\nselect = ["E"]\n',
      "conf/docs/README.txt": "x\n",
      "conf/run.sh": "exit 0\n",
      "a.py": UNUSED_IMPORT,
    },
  });
  const conf = path.join(repository.dir, "conf");
  fs.chmodSync(path.join(conf, "run.sh"), 0o755);
  fs.symlinkSync("docs/README.txt", path.join(conf, "notes"));
  repository.git("add", "-A");

  const result = check(repository, { tool: "ruff", mode: "enforcing" });
  assert.deepEqual(
    result.blockingFindings.map(({ code }) => code),
    ["F401"],
  );
  assert.equal(String(repository.git("diff", "--name-only")), "");
  assert.equal(fs.readlinkSync(path.join(conf, "notes")), "docs/README.txt");
});

test("a change that lowers the ceiling is held to the base branch's own ceiling under its configuration", (t) => {
  const ceiling = (maxFindings) => JSON.stringify({ tools: { ruff: { maxFindings } } });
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

test("the Python version of one project is not used to judge another", (t) => {
  const requires = (version) =>
    `${PROJECT}requires-python = ">=${version}"\n[tool.ruff.lint]\nselect = ["UP017"]\n`;
  const repository = change(t, {
    base: {
      "a/pyproject.toml": requires("3.9"),
      "a/x.py": "x = 1\n",
      "b/pyproject.toml": requires("3.9"),
      "b/y.py": "import datetime\n\nx = datetime.timezone.utc\n",
    },
    edit: { "a/pyproject.toml": requires("3.13") },
  });
  assert.equal(check(repository, { tool: "ruff", mode: "enforcing" }).ok, true);
});

test("a configuration outside the checked folder is put back when it is reached through a linked folder", (t) => {
  const repository = change(t, {
    base: {
      "project/ruff.toml": 'extend = "../conf/lint.cfg"\n',
      "shared/lint.cfg": '[lint]\nselect = ["F"]\n',
    },
    baseLinks: { conf: "shared" },
    edit: {
      "shared/lint.cfg": '[lint]\nselect = ["E"]\n',
      "project/a.py": UNUSED_IMPORT,
    },
  });
  const result = check(
    { ...repository, dir: path.join(repository.dir, "project") },
    { tool: "ruff", mode: "enforcing" },
  );
  assert.deepEqual(
    result.blockingFindings.map(({ code }) => code),
    ["F401"],
  );
});

test("a configuration in the root folder is put back when the checkout is reached through a link", (t) => {
  const repository = change(t, {
    base: { "ruff.toml": "" },
    edit: { "ruff.toml": '[lint]\nignore = ["ALL"]\n', "a.py": UNUSED_IMPORT },
  });
  const link = `${repository.dir}-link`;
  fs.symlinkSync(repository.dir, link);
  t.after(() => fs.rmSync(link));
  const result = check({ ...repository, dir: link }, { tool: "ruff", mode: "enforcing" });
  assert.deepEqual(
    result.blockingFindings.map(({ code }) => code),
    ["F401"],
  );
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
      new Set(result.blockingFindings.map(({ file }) => file)),
      new Set([name, other]),
    );
  });
}
