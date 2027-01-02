import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { writeBiomeStandards } from "./biome-fixture.mjs";
import { changeFixtureRepo, withTool, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const RUN_PATH = path.join(import.meta.dirname, "run.mjs");
const RATCHETS = ".github/static-analysis-ratchets.json";
const FINDS_ONE_PER_FILE = `#!/usr/bin/env bash
while [[ "$1" != -- ]]; do shift; done
shift
printf '%s:1:1: [error] planted violation (planted)\\n' "$@"
exit 1
`;
const REPORTS_EACH_LINE_AS_A_RULE = String.raw`#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const files = process.argv.slice(process.argv.indexOf("--") + 1);
const findings = files.flatMap((file) =>
  readFileSync(file, "utf8").trim().split("\n").map((ruleId) => ({ file, ruleId, message: "planted" })),
);
console.log(JSON.stringify(findings));
process.exitCode = findings.length > 0 ? 1 : 0;
`;
const UNUSED_IMPORT = "import os\n";
const BIOME = JSON.stringify({ root: true, formatter: { enabled: false } });
const ceiling = (tool, maxFindings) => JSON.stringify({ tools: { [tool]: { maxFindings } } });

function change(t, scenario) {
  const { dir, gitEnv, git } = changeFixtureRepo(scenario);
  git("add", "-A");
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-scope-bin-"));
  writePinnedTool(bin, "yamllint", FINDS_ONE_PER_FILE);
  writePinnedTool(bin, "ast-grep", REPORTS_EACH_LINE_AS_A_RULE);
  writeFiles(bin, {
    ".yamllint.yaml": "",
    "components/ast-grep/sgconfig.yaml": "",
    "components/ty/ty.toml": "",
  });
  writeBiomeStandards(bin);
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const env = { ...gitEnv, PATH: `${bin}:${gitEnv.PATH ?? ""}`, STANDARDS_DIR: bin };
  const enforce = (tool, options = {}) =>
    runStaticAnalysisCheck({
      tool,
      rootDir: dir,
      baseRef: "main",
      mode: "enforcing",
      standardsDir: bin,
      env,
      ...options,
    });
  return { dir, env, enforce };
}

const blockedFiles = ({ blockingFindings }) => [
  ...new Set(blockingFindings.map(({ file }) => file)),
];

const OLD_VIOLATION = { "old.yml": "a: 1\n", "clean.txt": "x\n" };

test("enforcing mode blocks a violation in a changed file and passes one in an unchanged file", (t) => {
  const { enforce } = change(t, { base: OLD_VIOLATION, edit: { "new.yml": "b: 1\n" } });
  const result = enforce("yamllint");
  assert.deepEqual(blockedFiles(result), ["new.yml"]);
  assert.match(result.scanScope, /^checked only the 1 changed file/u);

  const unrelated = change(t, { base: OLD_VIOLATION, edit: { "clean.txt": "y\n" } });
  assert.equal(unrelated.enforce("yamllint").ok, true);
});

const POSITIVE_FIRST = "positive-condition-first-python\n";

test("enforcing mode blocks a file that gains a finding of the positive-condition-first rules, and names the count", (t) => {
  const { enforce } = change(t, {
    base: { "old.py": POSITIVE_FIRST },
    edit: { "old.py": POSITIVE_FIRST.repeat(2), "new.sh": "positive-condition-first-shell\n" },
  });
  const result = enforce("ast-grep");
  assert.deepEqual(blockedFiles(result), ["new.sh", "old.py"]);
  assert.deepEqual(result.remedy.slice(0, 3), [
    "Blocked: these counts rose against the base branch.",
    "  new.sh [positive-condition-first-shell]: 0 before, 1 now",
    "  old.py [positive-condition-first-python]: 1 before, 2 now",
  ]);
  assert.match(result.remedy.at(-1), /^Not a fix: /u);
});

for (const [label, scenario, options] of [
  ["an edited file", { edit: { "old.py": `${POSITIVE_FIRST.trim()}\n\n` } }],
  ["a renamed file", { rename: [["old.py", "moved.py"]] }],
  ["a change of the settings", { edit: { "automation.json": "{}" } }],
  ["a run without a base branch", {}, { baseRef: "" }],
]) {
  test(`enforcing mode lists an old finding of the positive-condition-first rules and passes ${label}`, (t) => {
    const { enforce } = change(t, { base: { "old.py": POSITIVE_FIRST }, ...scenario });
    const result = enforce("ast-grep", options);
    assert.equal(result.ok, true);
    assert.equal(result.advisoryFindings.length, 1);
  });
}

for (const [label, baseRef] of [
  ["a pull request", "main"],
  ["a run without a base branch", ""],
]) {
  test(`auto mode with a ceiling does not count old findings of the positive-condition-first rules on ${label}`, (t) => {
    const { enforce } = change(t, {
      base: { "old.py": POSITIVE_FIRST, [RATCHETS]: ceiling("ast-grep", 0) },
      edit: { "old.py": `${POSITIVE_FIRST.trim()}\n\n` },
    });
    const result = enforce("ast-grep", { mode: "auto", baseRef });
    assert.equal(result.ok, true, result.remedy.join("\n"));
    assert.equal(result.advisoryFindings.length, 1);
  });
}

test("auto mode with a ceiling blocks a new finding of the positive-condition-first rules, and names the ceiling only for other rules", (t) => {
  const { enforce } = change(t, {
    base: { "old.py": POSITIVE_FIRST, [RATCHETS]: ceiling("ast-grep", 0) },
    edit: { "new.py": POSITIVE_FIRST, "new.ts": "no-boolean-literal-equality-ts\n" },
  });
  const result = enforce("ast-grep", { mode: "auto" });
  assert.deepEqual(blockedFiles(result), ["new.py", "new.ts"]);
  assert.match(result.remedy.join("\n"), /1 findings in total, and the ceiling/u);
});

test("enforcing mode blocks a new finding of the positive-condition-first rules in a file whose name has a backslash", (t) => {
  const { enforce } = change(t, {
    base: { "old.py": POSITIVE_FIRST },
    edit: { "a\\b.py": POSITIVE_FIRST },
  });
  assert.deepEqual(blockedFiles(enforce("ast-grep")), ["a/b.py"]);
});

test("a new link to a file with an old finding of the positive-condition-first rules does not block", (t) => {
  const { dir, env, enforce } = change(t, { base: { "old.py": POSITIVE_FIRST } });
  fs.symlinkSync("old.py", path.join(dir, "link.py"));
  execFileSync("git", ["add", "link.py"], { cwd: dir, env });
  for (const mode of ["auto", "enforcing"]) {
    const result = enforce("ast-grep", { mode });
    assert.equal(result.ok, true, result.remedy.join("\n"));
  }
});

test("enforcing mode still blocks an old finding of every other ast-grep rule in a changed file", (t) => {
  const { enforce } = change(t, {
    base: { "old.ts": "no-boolean-literal-equality-ts\n", "old.py": POSITIVE_FIRST },
    edit: {
      "old.ts": "no-boolean-literal-equality-ts\n\n",
      "old.py": `${POSITIVE_FIRST.trim()}\n\n`,
    },
  });
  const result = enforce("ast-grep");
  assert.deepEqual(blockedFiles(result), ["old.ts"]);
  assert.match(result.remedy[0], /enforcing mode allows no finding/u);
});

test("enforcing mode checks a renamed file under its new name", (t) => {
  const { enforce } = change(t, { base: OLD_VIOLATION, rename: [["old.yml", "moved.yml"]] });
  assert.deepEqual(blockedFiles(enforce("yamllint")), ["moved.yml"]);
});

test("enforcing mode checks every file on a run without a base branch", (t) => {
  const { enforce } = change(t, { base: OLD_VIOLATION });
  const result = enforce("yamllint", { baseRef: "" });
  assert.deepEqual(blockedFiles(result), ["old.yml"]);
  assert.match(result.scanScope, /^checked every file, because .*no base branch/u);
});

test("enforcing mode fails when the base branch cannot be read", (t) => {
  const { enforce } = change(t, { base: OLD_VIOLATION });
  assert.throws(
    () => enforce("yamllint", { baseRef: "missing" }),
    /the base branch missing is not in this clone/u,
  );
});

for (const [label, files] of [
  ["automation.json", { edit: { "automation.json": "{}" } }],
  [".github/automation.json", { edit: { ".github/automation.json": "{}" } }],
  ["the ratchet file", { edit: { [RATCHETS]: ceiling("yamllint", 0) } }],
  [
    "the name of automation.json",
    { base: { "automation.json": "{}" }, rename: [["automation.json", "old.json"]] },
  ],
]) {
  test(`enforcing mode checks every file when the change edits ${label}`, (t) => {
    const { enforce } = change(t, { ...files, base: { ...OLD_VIOLATION, ...files.base } });
    const result = enforce("yamllint");
    assert.deepEqual(blockedFiles(result), ["old.yml"]);
    assert.match(result.scanScope, /because this change edits the settings/u);
  });
}

test(
  "enforcing mode checks every file when the change edits the configuration of the tool",
  withTool("ruff"),
  (t) => {
    const { enforce } = change(t, {
      base: { "old.py": UNUSED_IMPORT, "ruff.toml": '[lint]\nselect = ["E"]\n' },
      edit: { "ruff.toml": '[lint]\nselect = ["F"]\n' },
    });
    assert.deepEqual(blockedFiles(enforce("ruff")), ["old.py"]);
  },
);

test("enforcing mode checks only changed files with a ceiling of 0, and every file with a higher one", (t) => {
  for (const [maxFindings, blocked] of [
    [0, ["new.yml"]],
    [5, ["new.yml", "old.yml"]],
  ]) {
    const { enforce } = change(t, {
      base: { ...OLD_VIOLATION, [RATCHETS]: ceiling("yamllint", maxFindings) },
      edit: { "new.yml": "b: 1\n" },
    });
    assert.deepEqual(blockedFiles(enforce("yamllint")), blocked);
  }
});

test("enforcing mode checks every file when a file name has a backslash", (t) => {
  const { enforce } = change(t, { base: OLD_VIOLATION, edit: { "a\\b.yml": "b: 1\n" } });
  const result = enforce("yamllint");
  assert.deepEqual(blockedFiles(result), ["a/b.yml", "old.yml"]);
  assert.match(result.scanScope, /a file name with a backslash/u);
});

test("enforcing mode checks every file when a checked file is a link to another file", (t) => {
  const { dir, env, enforce } = change(t, { base: OLD_VIOLATION, edit: { "clean.txt": "b: 1\n" } });
  fs.symlinkSync("clean.txt", path.join(dir, "linked.yml"));
  execFileSync("git", ["add", "linked.yml"], { cwd: dir, env });
  const result = enforce("yamllint");
  assert.deepEqual(blockedFiles(result), ["linked.yml", "old.yml"]);
  assert.match(result.scanScope, /linked\.yml is a link to another file/u);
});

test("enforcing mode checks every file when the checked folder is not the root of the repository", (t) => {
  const { dir, enforce } = change(t, {
    base: { "project/old.yml": "a: 1\n" },
    edit: { "project/new.yml": "b: 1\n" },
  });
  const result = enforce("yamllint", { rootDir: path.join(dir, "project") });
  assert.deepEqual(blockedFiles(result), ["new.yml", "old.yml"]);
});

for (const mode of ["auto", "enforcing"]) {
  test(`${mode} mode in a folder of the repository blocks a new finding of the positive-condition-first rules and passes old ones`, (t) => {
    const { dir, enforce } = change(t, {
      base: {
        "project/old.py": POSITIVE_FIRST,
        "project/former.py": POSITIVE_FIRST,
        "outside.go": "positive-condition-first-go\n",
      },
      rename: [
        ["project/former.py", "project/renamed.py"],
        ["outside.go", "project/moved.go"],
      ],
      edit: {
        "project/old.py": `${POSITIVE_FIRST.trim()}\n\n`,
        "project/new.sh": "positive-condition-first-shell\n",
        "outside.cs": "positive-condition-first-csharp\n",
      },
    });
    const result = enforce("ast-grep", { mode, rootDir: path.join(dir, "project") });
    assert.deepEqual(blockedFiles(result), ["new.sh"]);
  });
}

test("biome checks every changed file type that it checks in a whole run", (t) => {
  const { enforce } = change(t, {
    base: { "biome.json": BIOME, "old.ts": "debugger;\n" },
    edit: {
      "a.css": "a { color: red; color: red; }\n",
      "fixtures/b.ts": "debugger;\n",
      "notes.txt": "x\n",
    },
  });
  assert.deepEqual(blockedFiles(enforce("biome")), ["a.css", "fixtures/b.ts"]);
  assert.deepEqual(blockedFiles(enforce("biome", { baseRef: "" })), [
    "a.css",
    "fixtures/b.ts",
    "old.ts",
  ]);
});

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><title>a</title></svg>\n';
const WORKSPACE = '{\n  // folders\n  "folders": [{ "path": "." }]\n}\n';

for (const [file, valid, broken] of [
  ["icon.svg", SVG, SVG.replace("</title>", "")],
  ["demo.code-workspace", WORKSPACE, WORKSPACE.replace("]", "")],
]) {
  for (const mode of ["auto", "enforcing"]) {
    test(`biome ${mode} mode blocks a broken ${file} that is the whole change, and passes a valid one`, (t) => {
      for (const [content, blocked] of [
        [valid, []],
        [broken, [file]],
      ]) {
        const { enforce } = change(t, { base: { "biome.json": BIOME }, edit: { [file]: content } });
        const result = enforce("biome", { mode });
        assert.equal(result.skipped, false);
        assert.deepEqual(blockedFiles(result), blocked);
      }
    });
  }
}

test("biome leaves plugins out of a changed-files run when they are out of a whole run", (t) => {
  const { enforce } = change(t, {
    base: { "biome.json": BIOME },
    edit: { "plugins/a.ts": "debugger;\n", "b.ts": "debugger;\n" },
  });
  assert.deepEqual(blockedFiles(enforce("biome", { includePlugins: false })), ["b.ts"]);
});

test("biome checks every file when a change is too large to name each file", (t) => {
  const { enforce } = change(t, {
    base: { "biome.json": BIOME, "old.ts": "debugger;\n" },
    edit: Object.fromEntries(Array.from({ length: 1001 }, (_, n) => [`many/${String(n)}.txt`, ""])),
  });
  const result = enforce("biome");
  assert.deepEqual(blockedFiles(result), ["old.ts"]);
  assert.match(result.scanScope, /more than 1000 files/u);
});

test("ty blocks a type error that a change causes in an unchanged file", withTool("ty"), (t) => {
  const { enforce } = change(t, {
    base: {
      "names.py": "def size() -> int:\n    return 1\n",
      "user.py": "from names import size\n\ntotal: int = size()\n",
    },
    edit: { "names.py": 'def size() -> str:\n    return "1"\n' },
  });
  assert.deepEqual(blockedFiles(enforce("ty")), ["user.py"]);
});

test("the log says which files were checked", (t) => {
  const { dir, env } = change(t, { base: OLD_VIOLATION, edit: { "clean.txt": "y\n" } });
  const { GITHUB_OUTPUT: _output, GITHUB_STEP_SUMMARY: _summary, ...stepEnv } = env;
  const log = (baseRef) =>
    spawnSync(process.execPath, [RUN_PATH, "--tool=yamllint"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...stepEnv, STATIC_ANALYSIS_MODE: "enforcing", ROOT_DIR: dir, BASE_REF: baseRef },
    }).stdout;
  assert.match(log("main"), /^yamllint: checked only the 0 changed file\(s\)\. .*scheduled/mu);
  assert.match(log(""), /^yamllint: checked every file, because this run has no base branch/mu);
});
