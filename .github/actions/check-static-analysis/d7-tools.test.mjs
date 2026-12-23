import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { resolveAstGrepConfig } from "./tools/ast-grep.mjs";
import { resolveBiomeInvocation } from "./tools/biome.mjs";
import { createRepoSnapshot } from "./tools/git-snapshots.mjs";
import { resolveHadolintConfig } from "./tools/hadolint.mjs";
import { resolveRuffInvocation } from "./tools/ruff.mjs";
import { buildTyEnv, groupByPinnedRequirements } from "./tools/ty.mjs";
import { resolveYamllintConfig } from "./tools/yamllint.mjs";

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

test("D7 ast-grep resolves its config and blocks a new finding", () => {
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-d7-std-"));
  const { dir, gitEnv } = initFixtureRepo({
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
    assert.ok(
      resolveAstGrepConfig(dir, standardsDir).endsWith("sgconfig.yaml"),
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
      path.join(dir, "src", "clean.ts"),
      "export const x = false;\n",
    );
    execFileSync("git", ["add", "src/clean.ts"], {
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

test("ty, hadolint, and yamllint resolve standards defaults and skip cleanly when no matching files exist", () => {
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-std-p2-"));
  const { dir } = initFixtureRepo({ "README.md": "# empty\n" });
  try {
    fs.mkdirSync(path.join(standardsDir, "components", "ty"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(standardsDir, "components", "ty", "ty.toml"),
      "[rules]\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(standardsDir, ".hadolint.yaml"),
      "ignored: []\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(standardsDir, ".yamllint.yaml"),
      "extends: default\n",
      "utf8",
    );

    const tyEnv = buildTyEnv(standardsDir, {});
    assert.equal(tyEnv.XDG_CONFIG_HOME, path.join(standardsDir, "components"));
    assert.equal(tyEnv.APPDATA, path.join(standardsDir, "components"));
    assert.equal(
      resolveHadolintConfig(dir, standardsDir),
      path.join(standardsDir, ".hadolint.yaml"),
    );
    assert.equal(
      resolveYamllintConfig(dir, standardsDir),
      path.join(standardsDir, ".yamllint.yaml"),
    );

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

test("ty gets the pinned packages of the requirements file beside a scanned Python file", () => {
  const hash = `--hash=sha256:${"a".repeat(64)}`;
  const { dir } = initFixtureRepo({
    "tool/requirements.txt": `# pins\npygments==2.21.0 ; python_version >= "3.12" \\\n    ${hash} \\\n    ${hash}\n    # via x\n`,
    "tool/a.py": "import pygments\n",
    "tool/b.py": "import pygments\n",
    "plain/c.py": "x = 1\n",
  });
  assert.deepEqual(
    groupByPinnedRequirements(dir, ["tool/a.py", "plain/c.py", "tool/b.py"]),
    [
      {
        uvxArgs: ["--no-build", "--with-requirements", "tool/requirements.txt"],
        files: ["tool/a.py", "tool/b.py"],
      },
      { uvxArgs: [], files: ["plain/c.py"] },
    ],
  );
});

for (const line of [
  "-e ./pkg",
  "--index-url https://index.invalid/simple",
  "-r other.txt",
  "./pkg",
  "pkg @ file:///srv/pkg",
  "pkg==1.0 -e ./pkg",
  "pkg==1.0 ; python_version > '3' -e ./pkg",
  "pkg==1.0 ; python_version > '3'\r-e ./pkg",
  "# pins\r-e ./pkg",
  "pkg==${VERSION}",
  "pkg",
]) {
  test(`ty installs nothing from a requirements file that holds ${JSON.stringify(line)}`, () => {
    const { dir } = initFixtureRepo({
      "tool/requirements.txt": `pygments==2.21.0\n${line}\n`,
      "tool/a.py": "import pygments\n",
    });
    assert.deepEqual(groupByPinnedRequirements(dir, ["tool/a.py"]), [
      { uvxArgs: [], files: ["tool/a.py"] },
    ]);
  });
}
