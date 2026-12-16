import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { runStaticAnalysisCheck } from "./run.mjs";
import { resolveAstGrepConfig } from "./tools/ast-grep.mjs";
import { resolveBiomeInvocation } from "./tools/biome.mjs";
import { createRepoSnapshot } from "./tools/git-snapshots.mjs";
import { resolveGolangciConfig } from "./tools/golangci.mjs";
import { checkKnip, knipConfigChange } from "./tools/knip.mjs";
import {
  parseRequiresPythonTargetVersion,
  resolveRuffInvocation,
} from "./tools/ruff.mjs";

const EMPTY_GIT_CONFIG = path.join(
  os.tmpdir(),
  `sa-d7-gitconfig-${String(process.pid)}`,
);

before(() => {
  fs.writeFileSync(EMPTY_GIT_CONFIG, "", "utf8");
});

after(() => {
  fs.rmSync(EMPTY_GIT_CONFIG, { force: true });
});

function initFixtureRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-d7-"));
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: EMPTY_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "base"], {
    cwd: dir,
    env: gitEnv,
  });
  return { dir, gitEnv };
}

test("D7 ruff resolves synced complexity preset first and composes extend-select with downloaded standards", () => {
  const syncedDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-sync-"));
  const consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-cons-"));
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-std-"));
  try {
    fs.mkdirSync(path.join(syncedDir, ".github", "standards", "ruff"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(
        syncedDir,
        ".github",
        "standards",
        "ruff",
        "ruff-complexity.toml",
      ),
      "extend-select = ['C901', 'PLR0913']\n",
      "utf8",
    );
    fs.writeFileSync(path.join(syncedDir, "ruff.toml"), "line-length = 88\n");
    const syncedInv = resolveRuffInvocation(
      syncedDir,
      standardsDir,
      process.env,
    );
    assert.ok(syncedInv.configPath.endsWith("ruff-complexity.toml"));
    assert.deepEqual(syncedInv.extendSelect, []);

    fs.mkdirSync(path.join(standardsDir, "components", "ruff"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(standardsDir, "components", "ruff", "ruff-complexity.toml"),
      "extend-select = ['C901', 'PLR0913']\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(consumerDir, "ruff.toml"),
      "line-length = 100\n",
    );
    const composedInv = resolveRuffInvocation(
      consumerDir,
      standardsDir,
      process.env,
    );
    assert.equal(composedInv.configPath, path.join(consumerDir, "ruff.toml"));
    assert.deepEqual(composedInv.extendSelect, ["C901", "PLR0913"]);

    const noLocalCfgDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "sa-ruff-nolocal-"),
    );
    try {
      fs.writeFileSync(
        path.join(standardsDir, "ruff.toml"),
        "line-length = 88\n",
      );
      const fallbackInv = resolveRuffInvocation(
        noLocalCfgDir,
        standardsDir,
        process.env,
      );
      assert.equal(
        fallbackInv.configPath,
        path.join(standardsDir, "ruff.toml"),
      );
      assert.deepEqual(fallbackInv.extendSelect, ["C901", "PLR0913"]);
    } finally {
      fs.rmSync(noLocalCfgDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(syncedDir, { recursive: true, force: true });
    fs.rmSync(consumerDir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  }
});

test("parseRequiresPythonTargetVersion maps PEP 440 [project].requires-python floors to Ruff target versions", () => {
  const cases = [
    ['[project]\nrequires-python = ">=3.14"\n', "py314"],
    ['[project]\nrequires-python = ">=3.11,<4" # inline comment\n', "py311"],
    ["[project]\nrequires-python = '>=3.11.5'\n", "py311"],
    ['[project]\nrequires-python = "~=3.12"\n', "py312"],
    ['[project]\nrequires-python = "==3.13.*"\n', "py313"],
    ['[project]\nrequires-python = ">3.10"\n', "py310"],
    ['[project]\nrequires-python = ">=3.9, >=3.12"\n', "py312"],
    ['[project]\nrequires-python = ">=3.6"\n', ""],
    ['[project]\nrequires-python = ">=3.16"\n', ""],
    ['[project]\nrequires-python = "<3.13"\n', ""],
    ['[project]\nrequires-python = ">=2.7"\n', ""],
    ['[tool.other]\nrequires-python = ">=3.14"\n', ""],
    [
      '[project]\ndescription = """\n[tool.fake]\nrequires-python = ">=3.8"\n"""\nrequires-python = ">=3.14"\n',
      "py314",
    ],
  ];
  for (const [content, expected] of cases) {
    assert.equal(parseRequiresPythonTargetVersion(content), expected, content);
  }
});

test("D7 ruff derives --target-version from pyproject.toml unless config chain sets target-version", () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-pyver-"));
  try {
    fs.mkdirSync(path.join(repoDir, ".github", "standards", "ruff"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(repoDir, "pyproject.toml"),
      '[project]\nname = "demo"\nrequires-python = ">=3.14"\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "ruff.toml"),
      '[lint]\nselect = ["I"]\n',
      "utf8",
    );
    const extendTarget = path
      .relative(
        path.join(repoDir, ".github", "standards", "ruff"),
        path.join(repoDir, "ruff.toml"),
      )
      .replaceAll("\\", "/");
    fs.writeFileSync(
      path.join(
        repoDir,
        ".github",
        "standards",
        "ruff",
        "ruff-complexity.toml",
      ),
      `extend = "${extendTarget}"\n`,
      "utf8",
    );
    const derived = resolveRuffInvocation(repoDir, "", process.env);
    assert.equal(derived.targetVersion, "py314");

    fs.writeFileSync(
      path.join(repoDir, "ruff.toml"),
      'target-version = "py310"\n[lint]\nselect = ["I"]\n',
      "utf8",
    );
    const explicitInExtended = resolveRuffInvocation(repoDir, "", process.env);
    assert.equal(explicitInExtended.targetVersion, "");

    fs.rmSync(path.join(repoDir, ".github"), { recursive: true, force: true });
    fs.rmSync(path.join(repoDir, "ruff.toml"));
    fs.writeFileSync(
      path.join(repoDir, "pyproject.toml"),
      '[project]\nname = "demo"\nrequires-python = ">=3.14"\n\n[tool.ruff.lint]\nselect = ["I"]\n',
      "utf8",
    );
    const fromPyproject = resolveRuffInvocation(repoDir, "", process.env);
    assert.equal(
      fromPyproject.configPath,
      path.join(repoDir, "pyproject.toml"),
    );
    assert.equal(fromPyproject.targetVersion, "");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("D7 ruff honors consumer requires-python for stdlib import sorting and respects explicit target-version", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "pyproject.toml": '[project]\nname = "demo"\nrequires-python = ">=3.14"\n',
    "ruff.toml": '[lint]\nselect = ["I"]\n',
    "scripts/app.py": "import json\n\nprint(json)\n",
  });
  try {
    fs.writeFileSync(
      path.join(dir, "scripts", "app.py"),
      "import annotationlib\nimport json\nimport tomllib\n\nprint(annotationlib, json, tomllib)\n",
      "utf8",
    );
    execFileSync("git", ["add", "scripts/app.py"], { cwd: dir, env: gitEnv });

    const matched = runStaticAnalysisCheck({
      tool: "ruff",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env: gitEnv,
    });
    assert.equal(matched.ok, true);
    assert.deepEqual(matched.blockingFindings, []);

    fs.writeFileSync(
      path.join(dir, "ruff.toml"),
      'target-version = "py310"\n[lint]\nselect = ["I"]\n',
      "utf8",
    );
    const overridden = runStaticAnalysisCheck({
      tool: "ruff",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env: gitEnv,
    });
    assert.equal(overridden.ok, false);
    assert.ok(overridden.blockingFindings.some((f) => f.code === "I001"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("D7 biome complexity layering blocks six-parameter functions on changed files", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "biome.json": JSON.stringify({
      root: true,
      linter: { enabled: true, rules: { recommended: true } },
    }),
    ".github/standards/biome/biome-complexity.json": JSON.stringify({
      root: false,
      linter: {
        rules: {
          complexity: {
            useMaxParams: { level: "error", options: { max: 5 } },
          },
        },
      },
    }),
    "src/ok.ts": "export function ok(a: number): number {\n  return a;\n}\n",
  });
  try {
    const inv = resolveBiomeInvocation(dir, "", gitEnv);
    assert.ok(inv.complexityPath.endsWith("biome-complexity.json"));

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
      env: gitEnv,
    });
    assert.equal(res.ok, false);
    assert.ok(
      res.blockingFindings.some((f) => f.code.includes("useMaxParams")),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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

function layeredConfigLeftovers(dir) {
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(".sa-biome-cfg-"));
}

test("D7 biome complexity layering honors the repo config's vcs ignore file and files.includes", () => {
  const { dir, gitEnv } = initFixtureRepo({
    ".gitignore": "dist/\n",
    "biome.json": JSON.stringify({
      root: true,
      vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
      files: { includes: ["src/**"] },
      linter: { enabled: true, rules: { recommended: true } },
    }),
    ".github/standards/biome/biome-complexity.json": COMPLEXITY_PRESET,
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
      env: gitEnv,
    });
    assert.equal(res.ok, false);
    assert.ok(
      res.blockingFindings.some(
        (f) => f.file === "src/ok.ts" && f.code.includes("useMaxParams"),
      ),
    );
    assert.deepEqual(
      [...res.blockingFindings, ...res.advisoryFindings].filter((f) =>
        f.file.startsWith("scripts/"),
      ),
      [],
    );
    assert.deepEqual(layeredConfigLeftovers(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("D7 biome full scan drops diagnostics on its own layered config", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "biome.json": JSON.stringify({
      root: true,
      linter: { enabled: true, rules: { recommended: true } },
    }),
    ".github/standards/biome/biome-complexity.json": COMPLEXITY_PRESET,
    "src/ok.ts": "export function ok(a: number): number {\n  return a;\n}\n",
  });
  try {
    const res = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "enforcing",
      env: gitEnv,
    });
    assert.deepEqual(
      [...res.blockingFindings, ...res.advisoryFindings].filter((f) =>
        f.file.startsWith(".sa-biome-cfg-"),
      ),
      [],
    );
    assert.deepEqual(layeredConfigLeftovers(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("D7 biome keeps a parse error that already exists on base advisory", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "biome.json": JSON.stringify({
      root: true,
      linter: { enabled: true, rules: { recommended: true } },
    }),
    ".github/standards/biome/biome-complexity.json": COMPLEXITY_PRESET,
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

test("D7 ast-grep and golangci resolve configs cleanly and parse/enforce findings", () => {
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-d7-std-"));
  const { dir, gitEnv } = initFixtureRepo({
    "go.mod": "module example.com/demo\n\ngo 1.23\n",
    "pkg/ok.go": "package pkg\n\nfunc Ok() int { return 1 }\n",
    "src/clean.ts": "export const ready = true;\n",
  });
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-d7-bin-"));
  try {
    fs.mkdirSync(path.join(standardsDir, "components", "ast-grep"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(standardsDir, "components", "ast-grep", "sgconfig.yaml"),
      "ruleDirs: [rules]\n",
      "utf8",
    );
    fs.mkdirSync(path.join(standardsDir, "components", "go-analysis"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(
        standardsDir,
        "components",
        "go-analysis",
        "golangci-complexity.yml",
      ),
      "version: '2'\n",
      "utf8",
    );

    assert.ok(
      resolveAstGrepConfig(dir, standardsDir).endsWith("sgconfig.yaml"),
    );
    assert.ok(
      resolveGolangciConfig(dir, standardsDir).endsWith(
        "golangci-complexity.yml",
      ),
    );

    fs.writeFileSync(
      path.join(fakeBin, "ast-grep"),
      `#!/usr/bin/env bash
if grep -q "false" "${dir}/src/clean.ts" 2>/dev/null; then
  printf '[{"file":"src/clean.ts","ruleId":"no-boolean-literal-equality-ts","message":"Avoid boolean equality","range":{"start":{"line":0,"column":0}}}]\\n'
  exit 1
fi
printf '[]\\n'
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakeBin, "golangci-lint"),
      `#!/usr/bin/env bash
if [[ "$PWD" == "${dir}" ]]; then
  printf '{"Issues":[{"FromLinter":"gocyclo","Text":"cyclomatic complexity 17 is high","Pos":{"Filename":"pkg/ok.go","Line":3}}]}\\n'
  exit 1
fi
printf '{"Issues":[]}\\n'
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(dir, "src", "clean.ts"),
      "export const x = false;\n",
    );
    fs.writeFileSync(
      path.join(dir, "pkg", "ok.go"),
      "package pkg\n\nfunc Ok() int { return 2 }\n",
    );
    execFileSync("git", ["add", "src/clean.ts", "pkg/ok.go"], {
      cwd: dir,
      env: gitEnv,
    });

    const fakeEnv = {
      ...gitEnv,
      PATH: `${fakeBin}:${gitEnv.PATH || ""}`,
    };

    const astRes = runStaticAnalysisCheck({
      tool: "ast-grep",
      rootDir: dir,
      standardsDir,
      mode: "auto",
      baseRef: "HEAD",
      env: fakeEnv,
    });
    assert.equal(astRes.ok, false);
    assert.equal(astRes.blockingFindings[0]?.line, 1);

    const goRes = runStaticAnalysisCheck({
      tool: "golangci",
      rootDir: dir,
      standardsDir,
      mode: "auto",
      baseRef: "HEAD",
      env: fakeEnv,
    });
    assert.equal(goRes.ok, false);
    assert.equal(goRes.blockingFindings[0]?.code, "gocyclo");
    assert.equal(goRes.blockingFindings[0]?.line, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
    fs.rmSync(fakeBin, { recursive: true, force: true });
  }
});

test("biome prefers root standards biome.jsonc over root:false component config when repo has no local config", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "package.json": JSON.stringify({ name: "no-biome-cfg", type: "module" }),
  });
  const standardsDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "sa-d7-biomeroot-"),
  );
  try {
    fs.mkdirSync(path.join(standardsDir, "components", "biome"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(standardsDir, "components", "biome", "biome.json"),
      JSON.stringify({
        root: false,
        linter: { enabled: true, rules: { recommended: true } },
        formatter: {
          enabled: true,
          indentStyle: "space",
          indentWidth: 2,
          lineWidth: 100,
          lineEnding: "lf",
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(standardsDir, "biome.jsonc"),
      JSON.stringify({
        root: true,
        extends: ["./components/biome/biome.json"],
      }),
      "utf8",
    );
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "scripts", "check.mjs"),
      "export function greet(name) {\n  return name.trim();\n}\n",
      "utf8",
    );
    execFileSync("git", ["add", "scripts/check.mjs"], {
      cwd: dir,
      env: gitEnv,
    });
    const result = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      standardsDir,
      mode: "auto",
      baseRef: "HEAD",
      env: gitEnv,
    });
    assert.equal(result.ok, true);
    assert.equal(result.blockingFindings.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  }
});

test("knip compares against base revision analysis and blocks newly added unused exports in existing files", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "package.json": JSON.stringify({ name: "knip-fixture", type: "module" }),
    "knip.json": JSON.stringify({
      entry: ["src/index.mjs"],
      project: ["src/**/*.mjs"],
    }),
    "src/lib.mjs": "export const used = 1;\n",
    "src/index.mjs":
      'import { used } from "./lib.mjs";\nexport const out = used;\n',
  });
  try {
    fs.writeFileSync(
      path.join(dir, "src", "lib.mjs"),
      "export const used = 1;\nexport const newlyUnusedExport = 2;\n",
      "utf8",
    );
    execFileSync("git", ["add", "src/lib.mjs"], { cwd: dir, env: gitEnv });

    const knipRegressed = runStaticAnalysisCheck({
      tool: "knip",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env: gitEnv,
    });
    assert.equal(knipRegressed.ok, false);
    assert.ok(
      knipRegressed.blockingFindings.some((f) =>
        f.file.endsWith("src/lib.mjs"),
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const KNIP_FIXTURE = {
  "package.json": JSON.stringify({ name: "knip-fixture", type: "module" }),
  "knip.json": JSON.stringify({
    entry: ["src/index.mjs"],
    project: ["src/**/*.mjs"],
  }),
  "src/lib.mjs": "export const used = 1;\n",
  "src/index.mjs":
    'import { used } from "./lib.mjs";\nexport const out = used;\n',
};

/** Apply `change` to a committed knip fixture, stage it, and run knip against `HEAD`. */
function knipAfter(files, change) {
  const { dir, gitEnv } = initFixtureRepo(files);
  try {
    change(dir);
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });
    const logs = [];
    const result = checkKnip({
      rootDir: dir,
      env: gitEnv,
      mode: "auto",
      snapshot: createRepoSnapshot(dir, "HEAD"),
      log: (line) => logs.push(line),
    });
    return { result, logs };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("knip is skipped with a warning when the change edits knip's configuration", () => {
  const write = (rel, content) => (dir) =>
    fs.writeFileSync(path.join(dir, rel), content, "utf8");
  const cases = [
    ["knip.json is edited", write("knip.json", '{"entry": 5}'), "knip.json"],
    [
      "knip.json is removed",
      (dir) => fs.rmSync(path.join(dir, "knip.json")),
      "knip.json",
    ],
    [
      "knip.json is replaced by knip.ts",
      (dir) => {
        fs.rmSync(path.join(dir, "knip.json"));
        write("knip.ts", 'throw new Error("knip.ts ran");\n')(dir);
      },
      "knip.json, knip.ts",
    ],
    [
      "the knip field of package.json is added",
      write(
        "package.json",
        JSON.stringify({
          name: "knip-fixture",
          type: "module",
          knip: { entry: 5 },
        }),
      ),
      "the knip field of package.json",
    ],
  ];
  for (const [label, change, named] of cases) {
    const { result, logs } = knipAfter(KNIP_FIXTURE, change);
    assert.equal(result.ok, true, label);
    assert.equal(result.skipped, true, label);
    const reason = `knip runs only with the base branch's knip configuration, and this change edits ${named}`;
    assert.equal(result.report.summary, reason, label);
    assert.deepEqual(logs, [`[warn] knip: skipped: ${reason}`], label);
  }
});

test("knip runs with an unchanged .knip.json as its only configuration", () => {
  const files = { ...KNIP_FIXTURE, ".knip.json": KNIP_FIXTURE["knip.json"] };
  delete files["knip.json"];
  const { result, logs } = knipAfter(files, (dir) => {
    fs.writeFileSync(
      path.join(dir, "src", "lib.mjs"),
      "export const used = 1;\nexport const newlyUnusedExport = 2;\n",
      "utf8",
    );
  });
  assert.deepEqual(logs, []);
  assert.equal(result.skipped, false);
  assert.ok(
    result.blockingFindings.some((f) => f.file.endsWith("src/lib.mjs")),
  );
});

test("knipConfigChange treats a symlinked knip configuration on the base branch as unreadable", () => {
  const { dir, gitEnv } = initFixtureRepo(KNIP_FIXTURE);
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  try {
    fs.symlinkSync("knip.json", path.join(dir, ".knip.json"));
    git("add", ".knip.json");
    git("commit", "-q", "-m", "symlinked config");
    const reason =
      "the base branch's knip configuration could not be read as regular files";
    assert.equal(knipConfigChange(dir, { resolvedBaseRef: "HEAD" }), reason);
    fs.rmSync(path.join(dir, ".knip.json"));
    assert.equal(
      knipConfigChange(dir, { resolvedBaseRef: "HEAD" }),
      reason,
      "deleted on the head",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("knip still runs when package.json changes outside its knip field", () => {
  const files = {
    ...KNIP_FIXTURE,
    "package.json": JSON.stringify({
      name: "knip-fixture",
      type: "module",
      knip: { entry: ["src/index.mjs"], project: ["src/**/*.mjs"] },
    }),
  };
  delete files["knip.json"];
  const { result, logs } = knipAfter(files, (dir) => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ ...pkg, description: "changed" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "src", "lib.mjs"),
      "export const used = 1;\nexport const newlyUnusedExport = 2;\n",
      "utf8",
    );
  });
  assert.deepEqual(logs, []);
  assert.equal(result.skipped, false);
  assert.equal(result.ok, false);
  assert.ok(
    result.blockingFindings.some((f) => f.file.endsWith("src/lib.mjs")),
  );
});

test("knipConfigChange compares the working tree's knip configuration with the base branch", () => {
  const { dir, gitEnv } = initFixtureRepo({
    ...KNIP_FIXTURE,
    "sub/package.json": JSON.stringify({
      name: "sub",
      knip: { entry: ["a.mjs"] },
    }),
    "sub/knip.json": "{}",
  });
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  const change = (root = dir) =>
    knipConfigChange(root, { resolvedBaseRef: "HEAD" });
  try {
    assert.equal(knipConfigChange(dir, { resolvedBaseRef: null }), undefined);
    assert.equal(
      knipConfigChange(dir, { resolvedBaseRef: "no-such-ref" }),
      "the base branch's knip configuration could not be read as regular files",
      "a failed base read counts",
    );
    assert.equal(change(), undefined);
    assert.equal(change(path.join(dir, "sub")), undefined);

    fs.writeFileSync(
      path.join(dir, "src", "other.mjs"),
      "export {};\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "vite.config.ts"),
      "export default {};\n",
      "utf8",
    );
    assert.equal(change(), undefined, "other files are not knip configuration");

    fs.writeFileSync(path.join(dir, "knip.ts"), "export default {};\n", "utf8");
    assert.equal(
      change(),
      "this change edits knip.ts",
      "untracked config files count",
    );
    fs.rmSync(path.join(dir, "knip.ts"));

    git("mv", "knip.json", "renamed.json");
    assert.equal(
      change(),
      "this change edits knip.json",
      "a renamed config counts",
    );
    git("mv", "renamed.json", "knip.json");

    fs.symlinkSync("knip.json", path.join(dir, ".knip.json"));
    assert.equal(
      change(),
      "this change edits .knip.json",
      "a symlinked config counts",
    );
    fs.rmSync(path.join(dir, ".knip.json"));

    fs.writeFileSync(
      path.join(dir, "sub", "knip.json"),
      '{"entry": 5}',
      "utf8",
    );
    assert.equal(
      change(path.join(dir, "sub")),
      "this change edits knip.json",
      "a nested root",
    );
    assert.equal(change(), undefined);
    git("restore", "sub/knip.json");

    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ ...pkg, description: "changed" }, null, 2),
      "utf8",
    );
    assert.equal(
      change(),
      undefined,
      "a package.json edit outside the knip field",
    );
    fs.writeFileSync(
      path.join(dir, "package.json"),
      `\uFEFF${JSON.stringify(pkg)}`,
      "utf8",
    );
    assert.equal(change(), undefined, "a byte-order mark is ignored");
    fs.renameSync(
      path.join(dir, "package.json"),
      path.join(dir, "package.real.json"),
    );
    fs.symlinkSync("package.real.json", path.join(dir, "package.json"));
    assert.equal(change(), "package.json is not a regular file");
    fs.rmSync(path.join(dir, "package.json"));
    fs.renameSync(
      path.join(dir, "package.real.json"),
      path.join(dir, "package.json"),
    );
    fs.writeFileSync(path.join(dir, "package.json"), "{", "utf8");
    assert.equal(change(), "this change edits the knip field of package.json");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("knipConfigChange refuses a code configuration that imports anything but Node builtins and types", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "package.json": JSON.stringify({ name: "knip-fixture", type: "module" }),
    "knip.ts": "export default {};\n",
  });
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  const reasonFor = (config) => {
    fs.writeFileSync(path.join(dir, "knip.ts"), config, "utf8");
    git("add", "knip.ts");
    git("commit", "-q", "--allow-empty", "-m", "config");
    return knipConfigChange(dir, { resolvedBaseRef: "HEAD" });
  };
  const refused = "the knip configuration imports modules, so it is not run";
  try {
    for (const config of [
      "export default {};\n",
      'import type { KnipConfig } from "knip";\nexport default {} satisfies KnipConfig;\n',
      'import path from "node:path";\nimport { readFileSync } from "node:fs";\nexport default { entry: [path.join("src", "a.ts")] };\n',
      'export type { KnipConfig } from "knip";\nexport default {};\n',
    ]) {
      assert.equal(reasonFor(config), undefined, config);
    }
    for (const config of [
      'import { entry } from "./config/entry.js";\nexport default { entry };\n',
      'import config from "../shared/knip.js";\nexport default config;\n',
      'import base from "some-package";\nexport default base;\n',
      'import "./side-effect.js";\nexport default {};\n',
      'export { default } from "./other.js";\n',
      'export * from "./other.js";\n',
      'const c = require("./config.cjs");\nmodule.exports = c;\n',
      'const name = "./config.js";\nexport default (await import(name)).default;\n',
      'import fs from "fs";\nexport default {};\n',
      'import { type A, b } from "./types.js";\nexport default { b };\n',
    ]) {
      assert.equal(reasonFor(config), refused, config);
    }
    fs.writeFileSync(path.join(dir, "knip.ts"), "export default {};\n", "utf8");
    git("add", "knip.ts");
    git("commit", "-q", "--allow-empty", "-m", "config");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "knip-fixture" }),
      "utf8",
    );
    assert.equal(
      knipConfigChange(dir, { resolvedBaseRef: "HEAD" }),
      "this change edits the type field of package.json",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("knipConfigChange ignores the package type for a JSON configuration", () => {
  const { dir } = initFixtureRepo({
    "package.json": JSON.stringify({ name: "knip-fixture", type: "module" }),
    "knip.json": "{}",
  });
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "knip-fixture" }),
      "utf8",
    );
    assert.equal(knipConfigChange(dir, { resolvedBaseRef: "HEAD" }), undefined);
    assert.equal(
      knipConfigChange(dir, {
        baseRef: "refs/heads/no-such-branch",
        resolvedBaseRef: "",
      }),
      "the base branch reference could not be resolved",
    );
    assert.equal(
      knipConfigChange(dir, { baseRef: "", resolvedBaseRef: "" }),
      undefined,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("knip configuration names that knip itself does not read are not configuration", () => {
  const files = {
    ...KNIP_FIXTURE,
    "knip.config.mjs": "export default {};\n",
  };
  delete files["knip.json"];
  const { result } = knipAfter(files, (dir) =>
    fs.writeFileSync(path.join(dir, "knip.config.mjs"), "export {};\n"),
  );
  assert.equal(
    result.report.summary,
    "No explicit knip config (a knip config file or package.json#knip) or ratchet ceiling found",
  );
});

test("knipConfigChange refuses a knip root that is reached through a symbolic link", () => {
  const { dir } = initFixtureRepo({
    "packages/app/package.json": "{}",
    "other/app/package.json": "{}",
  });
  const change = (rel) =>
    knipConfigChange(path.join(dir, rel), { resolvedBaseRef: "HEAD" });
  const reason = "the knip root is reached through a symbolic link";
  try {
    assert.equal(change("packages/app"), undefined);
    fs.symlinkSync("other/app", path.join(dir, "linked"));
    fs.symlinkSync("other", path.join(dir, "parent"));
    fs.symlinkSync(".", path.join(dir, "self"));
    assert.equal(change("linked"), reason);
    assert.equal(change("parent/app"), reason);
    assert.equal(change("self/packages/app"), reason);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
