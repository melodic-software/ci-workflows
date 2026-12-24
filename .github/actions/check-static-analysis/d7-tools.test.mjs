import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { resolveBiomeInvocation } from "./tools/biome.mjs";
import { createRepoSnapshot } from "./tools/git-snapshots.mjs";
import { resolveRuffInvocation } from "./tools/ruff.mjs";
import { buildTyEnv } from "./tools/ty.mjs";

test("D7 ruff ignores a preset in the repository and composes extend-select with downloaded standards", () => {
  const consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-cons-"));
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-std-"));
  try {
    fs.mkdirSync(path.join(standardsDir, "components", "ruff"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(standardsDir, "components", "ruff", "ruff-complexity.toml"),
      "extend-select = ['C901', 'PLR0913']\n",
      "utf8",
    );
    writeFiles(consumerDir, {
      "ruff.toml": "line-length = 100\n",
      ".github/standards/ruff/ruff-complexity.toml": "[lint]\nselect = []\n",
    });
    const composedInv = resolveRuffInvocation(consumerDir, standardsDir, process.env);
    assert.equal(composedInv.configPath, path.join(consumerDir, "ruff.toml"));
    assert.deepEqual(composedInv.extendSelect, ["C901", "PLR0913"]);

    const noLocalCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-nolocal-"));
    try {
      fs.writeFileSync(path.join(standardsDir, "ruff.toml"), "line-length = 88\n");
      const fallbackInv = resolveRuffInvocation(noLocalCfgDir, standardsDir, process.env);
      assert.equal(fallbackInv.configPath, path.join(standardsDir, "ruff.toml"));
      assert.deepEqual(fallbackInv.extendSelect, ["C901", "PLR0913"]);
    } finally {
      fs.rmSync(noLocalCfgDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(consumerDir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  }
});

const COMPLEXITY_PRESET = JSON.stringify({
  root: false,
  linter: {
    rules: {
      complexity: {
        useMaxParams: { level: "error", options: { max: 5 } },
      },
    },
  },
});

function standardsWithBiomePreset(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-biome-std-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, {
    "components/biome/biome-complexity.json": COMPLEXITY_PRESET,
  });
  return dir;
}

const WEAK_PRESET = ".github/standards/biome/biome-complexity.json";

for (const [source, files] of [
  ["with no preset of its own", {}],
  [
    "whose own weaker preset the root config extends",
    {
      "biome.json": JSON.stringify({
        root: true,
        extends: [`./${WEAK_PRESET}`],
      }),
      [WEAK_PRESET]: JSON.stringify({ root: false }),
    },
  ],
]) {
  test(`D7 biome blocks six-parameter functions in a repository ${source}`, (t) => {
    const standardsDir = standardsWithBiomePreset(t);
    const { dir, gitEnv } = initFixtureRepo({
      "biome.json": JSON.stringify({ root: true }),
      "src/ok.ts": "export function ok(a: number): number {\n  return a;\n}\n",
      ...files,
    });
    try {
      assert.equal(
        resolveBiomeInvocation(dir, standardsDir, gitEnv).configPaths.at(-1),
        path.join(standardsDir, "components", "biome", "biome-complexity.json"),
      );

      fs.writeFileSync(
        path.join(dir, "src", "ok.ts"),
        "export function tooMany(a: number, b: number, c: number, d: number, e: number, f: number): number {\n  return a + b + c + d + e + f;\n}\n",
        "utf8",
      );
      execFileSync("git", ["add", "src/ok.ts"], { cwd: dir, env: gitEnv });

      const res = runStaticAnalysisCheck({
        tool: "biome",
        rootDir: dir,
        mode: "auto",
        baseRef: "HEAD",
        standardsDir,
        env: gitEnv,
      });
      assert.equal(res.ok, false);
      assert.ok(res.blockingFindings.some((f) => f.code.includes("useMaxParams")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

const STANDARDS_RULES = JSON.stringify({
  root: false,
  linter: { rules: { suspicious: { noConsole: "error" } } },
  formatter: { indentStyle: "space", lineWidth: 100 },
  html: { formatter: { enabled: true } },
});

const SIX_PARAMETERS_AND_CONSOLE =
  "export function report(a: number, b: number, c: number, d: number, e: number, f: number): void {\n  console.log(a + b + c + d + e + f);\n}\n";

function blockedByStandardsUnder(t, rootFile, changedRootFile = rootFile) {
  const standardsDir = standardsWithBiomePreset(t);
  writeFiles(standardsDir, { "components/biome/biome.json": STANDARDS_RULES });
  const { dir, gitEnv } = initFixtureRepo({
    "biome.json": JSON.stringify({ root: true, ...rootFile }),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, {
    "biome.json": JSON.stringify({ root: true, ...changedRootFile }),
    "src/report.ts": SIX_PARAMETERS_AND_CONSOLE,
    "generated/report.ts": SIX_PARAMETERS_AND_CONSOLE,
  });
  execFileSync("git", ["add", "."], { cwd: dir, env: gitEnv });
  return runStaticAnalysisCheck({
    tool: "biome",
    rootDir: dir,
    mode: "auto",
    baseRef: "HEAD",
    standardsDir,
    env: gitEnv,
  })
    .blockingFindings.map(({ file, code }) => `${file} ${code}`)
    .sort();
}

test("biome applies the standards rules under a root file that only sets the scope", (t) => {
  assert.deepEqual(blockedByStandardsUnder(t, { files: { includes: ["src/**"] } }), [
    "src/report.ts lint/complexity/useMaxParams",
    "src/report.ts lint/suspicious/noConsole",
  ]);
});

test("biome lets a root file change the standards rules but not the complexity preset", (t) => {
  assert.deepEqual(
    blockedByStandardsUnder(t, {
      files: { includes: ["src/**"] },
      linter: {
        rules: {
          complexity: { useMaxParams: "off" },
          suspicious: { noConsole: "off" },
        },
      },
    }),
    ["src/report.ts lint/complexity/useMaxParams"],
  );
});

test("biome keeps a standards rule for the change that turns it off in the root file", (t) => {
  const files = { includes: ["src/**"] };
  assert.deepEqual(
    blockedByStandardsUnder(
      t,
      { files },
      { files, linter: { rules: { suspicious: { noConsole: "off" } } } },
    ),
    ["src/report.ts lint/complexity/useMaxParams", "src/report.ts lint/suspicious/noConsole"],
  );
});

const UNFORMATTED = {
  "src/biomes.json": '{"a":1}',
  "src/data.json": '{"a":1}',
  "src/page.htm": "<p>a</p  >",
  "src/page.html": "<p>a</p  >",
  "src/settings.jsonc": '{"a":1}',
  "src/style.css": "a{color:red}",
};
const NEVER_CHECKED = {
  "obj/biome.json": '{"root":true}',
  "obj/restored.json": '{"a":1}',
  "src/package-lock.json": '{"a":1}',
  "src/packages.lock.json": '{"a":1}',
};

test("biome judges the base with the rules of the change that switches a rule on", (t) => {
  const { dir, gitEnv } = initFixtureRepo({
    "biome.json": '{ "root": true, "linter": { "enabled": false } }\n',
    "src/old.js": "debugger;\n",
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, {
    "biome.json": '{ "root": true }\n',
    "src/old.js": "debugger;\nalert();\n",
  });

  const result = runStaticAnalysisCheck({
    tool: "biome",
    rootDir: dir,
    mode: "auto",
    baseRef: "HEAD",
    env: gitEnv,
  });

  assert.equal(result.ok, true, result.remedy.join("\n"));
  assert.deepEqual(
    result.advisoryFindings.map(({ code }) => code),
    ["lint/suspicious/noDebugger"],
  );
});

for (const [description, repositoryFiles] of [
  ["without a Biome file", {}],
  [
    "whose Biome file sets the scope",
    { "biome.json": '{ "root": true, "files": { "includes": ["src/**"] } }\n' },
  ],
]) {
  for (const [mode, baseRef] of [
    ["auto", "HEAD"],
    ["enforcing", undefined],
  ]) {
    test(`biome ${mode} mode checks CSS, HTML and JSON, but no lockfile or ignored folder, in a repository ${description}`, (t) => {
      const standardsDir = standardsWithBiomePreset(t);
      writeFiles(standardsDir, {
        "components/biome/biome.json": STANDARDS_RULES,
        "biome.jsonc": '{ "root": true, "files": { "includes": ["nothing/**"] } }',
      });
      const { dir, gitEnv } = initFixtureRepo({ ".gitignore": "obj/\n", ...repositoryFiles });
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeFiles(dir, { ...UNFORMATTED, ...NEVER_CHECKED });
      execFileSync("git", ["add", "."], { cwd: dir, env: gitEnv });

      const check = () =>
        runStaticAnalysisCheck({
          tool: "biome",
          rootDir: dir,
          mode,
          baseRef,
          standardsDir,
          env: gitEnv,
        });
      const { blockingFindings } = check();

      assert.deepEqual(blockingFindings.map(({ file }) => file).sort(), Object.keys(UNFORMATTED));

      const [biome] = resolveBiomeInvocation(dir, standardsDir, gitEnv).cmd;
      const PATH = [path.dirname(biome), gitEnv.PATH].join(path.delimiter);
      const fixes = blockingFindings.map(({ message }) => /`(.*)`/u.exec(message)?.[1]);
      for (const fix of fixes) {
        execFileSync("bash", ["-ec", fix], {
          cwd: dir,
          env: { ...gitEnv, PATH, STANDARDS_DIR: standardsDir },
        });
      }
      assert.deepEqual(check().blockingFindings, []);
    });
  }
}

for (const [ignoreFile, rules] of [
  [".gitignore", { ".gitignore": "obj/\n" }],
  [".ignore", { ".gitignore": "node_modules\n", ".ignore": "obj/\n" }],
]) {
  for (const [mode, baseRef] of [
    ["auto", "HEAD"],
    ["enforcing", undefined],
  ]) {
    test(`biome ${mode} mode blocks a tracked file that ${ignoreFile} hides from it`, (t) => {
      const { dir, gitEnv } = initFixtureRepo({ "biome.json": '{ "root": true }\n', ...rules });
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      writeFiles(dir, { "obj/hidden.js": "debugger;\n" });
      execFileSync("git", ["add", "--force", "."], { cwd: dir, env: gitEnv });

      const { blockingFindings } = runStaticAnalysisCheck({
        tool: "biome",
        rootDir: dir,
        mode,
        baseRef,
        env: gitEnv,
      });

      assert.deepEqual(
        blockingFindings.map(({ file, code }) => [file, code]),
        [["obj/hidden.js", "ignored-file"]],
      );
    });
  }
}

test("biome auto mode blocks an edit of a file that a merged .gitignore rule already hides", (t) => {
  const { dir, gitEnv } = initFixtureRepo({ "src/a.js": "alert();\n" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, { ".gitignore": "src/\n" });
  execFileSync("git", ["add", "."], { cwd: dir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "hide"], { cwd: dir, env: gitEnv });
  writeFiles(dir, { "src/a.js": "debugger;\n" });

  const { blockingFindings } = runStaticAnalysisCheck({
    tool: "biome",
    rootDir: dir,
    mode: "auto",
    baseRef: "HEAD",
    env: gitEnv,
  });

  assert.deepEqual(
    blockingFindings.map(({ code }) => code),
    ["ignored-file"],
  );
});

for (const mode of ["auto", "enforcing"]) {
  test(`biome ${mode} mode passes a change that only touches files its configuration ignores`, () => {
    const { dir, gitEnv } = initFixtureRepo({
      "biome.json": JSON.stringify({
        root: true,
        files: { includes: ["src/**"] },
        formatter: { enabled: false },
      }),
      "generated/a.js": "var a = 1;\n",
    });
    try {
      writeFiles(dir, { "generated/a.js": "var a = 2;\n" });
      const result = runStaticAnalysisCheck({
        tool: "biome",
        rootDir: dir,
        mode,
        baseRef: "HEAD",
        env: gitEnv,
      });
      assert.equal(result.ok, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("biome compares a renamed file with its old path", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "biome.json": JSON.stringify({ root: true, formatter: { enabled: false } }),
    "old.js": "debugger;\n",
  });
  try {
    execFileSync("git", ["mv", "old.js", "new.js"], { cwd: dir, env: gitEnv });
    const result = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env: gitEnv,
    });
    assert.equal(result.ok, true, result.remedy.join("\n"));
    assert.ok(result.advisoryFindings.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("D7 biome complexity layering honors the repo config's vcs ignore file and files.includes", (t) => {
  const standardsDir = standardsWithBiomePreset(t);
  const { dir, gitEnv } = initFixtureRepo({
    ".gitignore": "dist/\n",
    "biome.json": JSON.stringify({
      root: true,
      vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
      files: { includes: ["src/**"] },
      linter: { enabled: true, rules: { recommended: true } },
    }),
    "src/ok.ts": "export function ok(a: number): number {\n  return a;\n}\n",
    "scripts/workflow.js": "const done = true;\nif (done) return;\n",
  });
  try {
    fs.writeFileSync(
      path.join(dir, "src", "ok.ts"),
      "export function tooMany(a: number, b: number, c: number, d: number, e: number, f: number): number {\n  return a + b + c + d + e + f;\n}\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "scripts", "workflow.js"),
      "const finished = true;\nif (finished) return;\n",
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: dir, env: gitEnv });

    const res = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      standardsDir,
      env: gitEnv,
    });
    assert.equal(res.ok, false);
    assert.ok(
      res.blockingFindings.some((f) => f.file === "src/ok.ts" && f.code.includes("useMaxParams")),
    );
    assert.deepEqual(
      [...res.blockingFindings, ...res.advisoryFindings].filter((f) =>
        f.file.startsWith("scripts/"),
      ),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("D7 biome keeps a parse error that already exists on base advisory", (t) => {
  const standardsDir = standardsWithBiomePreset(t);
  const { dir, gitEnv } = initFixtureRepo({
    "biome.json": JSON.stringify({
      root: true,
      linter: { enabled: true, rules: { recommended: true } },
    }),
    "scripts/workflow.js": "const done = true;\nif (done) return;\n",
  });
  try {
    fs.writeFileSync(
      path.join(dir, "scripts", "workflow.js"),
      "const finished = true;\nif (finished) return;\n",
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: dir, env: gitEnv });

    const res = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      standardsDir,
      env: gitEnv,
    });
    assert.equal(res.ok, true);
    assert.ok(
      res.advisoryFindings.some(
        (f) => f.file === "scripts/workflow.js" && f.code.includes("parse"),
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const FINDS_PLANTED_UNDER_ORG_RULES = `#!/usr/bin/env bash
while [[ "$1" != --config* ]]; do shift || exit 2; done
if grep -q org-rules "$2" && grep -q planted "\${@: -1}"; then
  cat "$(dirname "$0")/findings"
  exit 1
fi
printf '[]'
`;

const FINDS_PLANTED_IN_PATHS_OR_WHOLE_TREE = `#!/usr/bin/env bash
paths=()
while (($#)); do
  case "$1" in
    --) shift; paths+=("$@"); break ;;
    --config) shift 2 ;;
    -*) shift ;;
    *) paths+=("$1"); shift ;;
  esac
done
[[ "\${paths[0]}" == scan ]] || exit 2
paths=("\${paths[@]:1}")
((\${#paths[@]})) || paths=(.)
grep -rqx planted -- "\${paths[@]}" || { printf '[]'; exit 0; }
cat "$(dirname "$0")/findings"
exit 1
`;

const STANDARDS_ONLY_TOOLS = [
  {
    tool: "ast-grep",
    standardsConfig: "components/ast-grep/sgconfig.yaml",
    repositoryConfigs: [
      "sgconfig.yaml",
      "sgconfig.yml",
      ".github/standards/ast-grep/sgconfig.yaml",
    ],
    source: "src/flag.ts",
    finding: {
      file: "src/flag.ts",
      ruleId: "planted",
      message: "planted violation",
      range: { start: { line: 0, column: 0 } },
    },
  },
  {
    tool: "hadolint",
    standardsConfig: ".hadolint.yaml",
    repositoryConfigs: [".hadolint.yaml", ".hadolint.yml"],
    source: "Dockerfile",
    finding: {
      file: "Dockerfile",
      line: 1,
      code: "planted",
      message: "planted violation",
      level: "error",
    },
  },
  {
    tool: "yamllint",
    standardsConfig: ".yamllint.yaml",
    repositoryConfigs: [".yamllint", ".yamllint.yaml", ".yamllint.yml"],
    source: "data.yml",
    output: "data.yml:1:1: [error] planted violation (planted)\n",
  },
];

function fakeScannerEnv(t, gitEnv, { tool, script, finding, output = JSON.stringify([finding]) }) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-fake-scanner-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  writeFiles(bin, { findings: output });
  writePinnedTool(bin, tool, script);
  return { ...gitEnv, PATH: `${bin}:${gitEnv.PATH || ""}` };
}

function changeWithOwnConfigs(t, subject) {
  const { tool, source, repositoryConfigs } = subject;
  const { dir, gitEnv } = initFixtureRepo({ [source]: "clean\n" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, {
    [source]: "planted\n",
    ...Object.fromEntries(repositoryConfigs.map((file) => [file, ""])),
  });
  return {
    tool,
    rootDir: dir,
    baseRef: "HEAD",
    env: fakeScannerEnv(t, gitEnv, {
      ...subject,
      script: FINDS_PLANTED_UNDER_ORG_RULES,
    }),
  };
}

for (const subject of STANDARDS_ONLY_TOOLS) {
  for (const mode of ["auto", "enforcing"]) {
    test(`${subject.tool} ${mode} mode blocks a violation in a change that adds its own empty configuration`, (t) => {
      const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-own-config-std-"));
      t.after(() => fs.rmSync(standardsDir, { recursive: true, force: true }));
      writeFiles(standardsDir, { [subject.standardsConfig]: "org-rules\n" });
      const result = runStaticAnalysisCheck({
        ...changeWithOwnConfigs(t, subject),
        mode,
        standardsDir,
      });
      assert.equal(result.ok, false);
      assert.deepEqual(
        result.blockingFindings.map(({ file, line }) => ({ file, line })),
        [{ file: subject.source, line: 1 }],
      );
    });

    test(`${subject.tool} ${mode} mode fails without the standards configuration`, (t) => {
      assert.throws(
        () =>
          runStaticAnalysisCheck({
            ...changeWithOwnConfigs(t, subject),
            mode,
          }),
        ({ message }) =>
          message.includes(subject.standardsConfig) && message.includes("STANDARDS_DIR"),
      );
    });
  }
}

const FINDS_PLANTED_AFTER_SEPARATOR = `#!/usr/bin/env bash
while [[ "\${1?no -- before the file names}" != -- ]]; do shift; done
shift
grep -qx planted -- "$@" || { printf '[]'; exit 0; }
cat "$(dirname "$0")/findings"
exit 1
`;

test("hadolint reads a file named like an option as a file", (t) => {
  const source = "--ignore=DL3006.Dockerfile";
  const { dir, gitEnv } = initFixtureRepo({ [source]: "planted\n" });
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-hadolint-std-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  });
  writeFiles(standardsDir, { ".hadolint.yaml": "" });

  const result = runStaticAnalysisCheck({
    tool: "hadolint",
    rootDir: dir,
    mode: "enforcing",
    standardsDir,
    env: fakeScannerEnv(t, gitEnv, {
      tool: "hadolint",
      script: FINDS_PLANTED_AFTER_SEPARATOR,
      finding: { file: source, line: 1, code: "planted", message: "planted violation" },
    }),
  });

  assert.deepEqual(
    result.blockingFindings.map(({ file }) => file),
    [source],
  );
});

test("ast-grep auto mode blocks a new violation when the change renames a file to an ast-grep option", (t) => {
  const [{ tool, standardsConfig, source, finding }] = STANDARDS_ONLY_TOOLS;
  const { dir, gitEnv } = initFixtureRepo({ "src/old.ts": "clean\n" });
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-option-std-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  });
  writeFiles(standardsDir, { [standardsConfig]: "org-rules\n" });
  execFileSync("git", ["mv", "--", "src/old.ts", "--globs=!zz.ts"], {
    cwd: dir,
    env: gitEnv,
  });
  writeFiles(dir, { [source]: "planted\n" });
  execFileSync("git", ["add", source], { cwd: dir, env: gitEnv });

  const result = runStaticAnalysisCheck({
    tool,
    rootDir: dir,
    baseRef: "HEAD",
    mode: "auto",
    standardsDir,
    env: fakeScannerEnv(t, gitEnv, {
      tool,
      script: FINDS_PLANTED_IN_PATHS_OR_WHOLE_TREE,
      finding,
    }),
  });

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.blockingFindings.map(({ file, line }) => ({ file, line })),
    [{ file: source, line: 1 }],
  );
});

test("createRepoSnapshot refuses a root directory that git reads as its own bare repository", () => {
  const { dir, gitEnv } = initFixtureRepo({ "sub/package.json": "{}" });
  const sub = path.join(dir, "sub");
  try {
    assert.equal(createRepoSnapshot(sub, "HEAD").resolvedBaseRef, "HEAD");
    execFileSync("git", ["init", "-q", "--bare", "."], {
      cwd: sub,
      env: gitEnv,
    });
    assert.throws(
      () => createRepoSnapshot(sub, "HEAD"),
      /the root directory is a bare git repository/u,
    );
    execFileSync("git", ["config", "-f", "config", "core.bare", "false"], {
      cwd: sub,
      env: gitEnv,
    });
    assert.throws(
      () => createRepoSnapshot(sub, "HEAD"),
      /the root directory is a bare git repository/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ty resolves standards defaults, and tools skip cleanly when no matching files exist", () => {
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-std-p2-"));
  const { dir } = initFixtureRepo({ "README.md": "# empty\n" });
  try {
    fs.mkdirSync(path.join(standardsDir, "components", "ty"), {
      recursive: true,
    });
    fs.writeFileSync(path.join(standardsDir, "components", "ty", "ty.toml"), "[rules]\n", "utf8");

    const tyEnv = buildTyEnv(standardsDir, {});
    assert.equal(tyEnv.XDG_CONFIG_HOME, path.join(standardsDir, "components"));
    assert.equal(tyEnv.APPDATA, path.join(standardsDir, "components"));

    for (const tool of ["ty", "hadolint", "yamllint", "tombi"]) {
      const res = runStaticAnalysisCheck({
        tool,
        rootDir: dir,
        standardsDir,
        mode: "auto",
      });
      assert.equal(res.ok, true, `${tool} should skip cleanly on empty repo`);
      assert.equal(res.skipped, true, `${tool} should mark skipped`);
    }
  } finally {
    fs.rmSync(standardsDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
