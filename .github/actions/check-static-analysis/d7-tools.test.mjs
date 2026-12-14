import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { runStaticAnalysisCheck } from "./run.mjs";
import { resolveAstGrepConfig } from "./tools/ast-grep.mjs";
import { resolveBiomeInvocation } from "./tools/biome.mjs";
import { resolveGolangciConfig } from "./tools/golangci.mjs";
import { resolveRuffInvocation } from "./tools/ruff.mjs";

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
