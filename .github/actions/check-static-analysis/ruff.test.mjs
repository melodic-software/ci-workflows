import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { runStaticAnalysisCheck } from "./run.mjs";
import {
  parseRequiresPythonTargetVersion,
  resolveRuffInvocation,
} from "./tools/ruff.mjs";

const EMPTY_GIT_CONFIG = path.join(
  os.tmpdir(),
  `sa-ruff-gitconfig-${String(process.pid)}`,
);

before(() => {
  fs.writeFileSync(EMPTY_GIT_CONFIG, "", "utf8");
});

after(() => {
  fs.rmSync(EMPTY_GIT_CONFIG, { force: true });
});

function initFixtureRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-"));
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

test("parseRequiresPythonTargetVersion maps PEP 440 [project].requires-python floors to Ruff target versions", () => {
  const cases = [
    ['[project]\nrequires-python = ">=3.14"\n', "py314"],
    ['["project"]\n"requires-python" = ">=3.14"\n', "py314"],
    ["project.'requires-python' = '>=3.13'\n", "py313"],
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

test("ruff derives --target-version from pyproject.toml unless config chain sets target-version", () => {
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
    assert.equal(
      resolveRuffInvocation(repoDir, "", process.env).targetVersion,
      "py314",
    );

    for (const spelling of [
      'target-version = "py310"\n',
      '"target-version" = "py310"\n',
      "'target-version' = 'py310'\n",
      'target-version = """py310"""\n',
    ]) {
      fs.writeFileSync(
        path.join(repoDir, "ruff.toml"),
        `${spelling}[lint]\nselect = ["I"]\n`,
        "utf8",
      );
      assert.equal(
        resolveRuffInvocation(repoDir, "", process.env).targetVersion,
        "",
        spelling,
      );
    }

    const sharedBaseDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "sa-ruff-ext-"),
    );
    try {
      fs.writeFileSync(
        path.join(sharedBaseDir, "base.toml"),
        'target-version = "py310"\n[lint]\nselect = ["I"]\n',
        "utf8",
      );
      for (const [extendSpec, customEnv] of [
        [
          `"$\{RUFF_BASE}/base.toml"`,
          { ...process.env, RUFF_BASE: sharedBaseDir },
        ],
        [
          '"$RUFF_BASE/base.toml"',
          { ...process.env, RUFF_BASE: sharedBaseDir },
        ],
        ['"~/base.toml"', { ...process.env, HOME: sharedBaseDir }],
      ]) {
        fs.writeFileSync(
          path.join(repoDir, "ruff.toml"),
          `extend = ${extendSpec}\n`,
          "utf8",
        );
        assert.equal(
          resolveRuffInvocation(repoDir, "", customEnv).targetVersion,
          "",
          extendSpec,
        );
      }
    } finally {
      fs.rmSync(sharedBaseDir, { recursive: true, force: true });
    }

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

test("ruff honors consumer requires-python for stdlib import sorting and respects explicit target-version", () => {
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
      '"target-version" = "py310"\n[lint]\nselect = ["I"]\n',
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
