import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { runStaticAnalysisCheck } from "./run.mjs";
import { parseRequiresPythonTargetVersion, resolveRuffInvocation } from "./tools/ruff.mjs";

const EMPTY_GIT_CONFIG = path.join(os.tmpdir(), `sa-ruff-gitconfig-${String(process.pid)}`);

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
    ['[project]\nrequires-python = "===3.10"\n', "py310"],
    ['[project]\nrequires-python = "=== 3.10.4"\n', "py310"],
    ['[project]\nrequires-python = "===3.10.*"\n', ""],
    ['[project]\nrequires-python = "===3.12, >=3.10"\n', "py310"],
    ['[project]\nrequires-python = ">=3.9, >=3.12"\n', "py39"],
    ['[project]\nrequires-python = ">=3, >=3.12"\n', "py312"],
    ['[project]\nrequires-python = ">=2, >=3.10"\n', "py310"],
    ['[project]\nrequires-python = ">=3"\n', ""],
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

test("ruff without a ruff on PATH runs the version the ruff action pins", (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-bin-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const action = fs.readFileSync(
    path.join(import.meta.dirname, "..", "ruff", "action.yml"),
    "utf8",
  );
  fs.writeFileSync(path.join(bin, "uvx"), "#!/bin/sh\n", { mode: 0o755 });
  const [, pinned] = action.match(/^ {2}version:\n(?: {4}.*\n)*? {4}default: (\S+)$/mu);
  assert.deepEqual(resolveRuffInvocation(bin, "", { PATH: bin }).cmd, ["uvx", `ruff@${pinned}`]);
});

test("ruff derives --target-version from pyproject.toml unless config chain sets target-version", () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-pyver-"));
  try {
    fs.writeFileSync(
      path.join(repoDir, "pyproject.toml"),
      '[project]\nname = "demo"\nrequires-python = ">=3.14"\n',
      "utf8",
    );
    fs.writeFileSync(path.join(repoDir, "ruff.toml"), '[lint]\nselect = ["I"]\n', "utf8");
    assert.equal(resolveRuffInvocation(repoDir, "", process.env).targetVersion, "py314");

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
      assert.equal(resolveRuffInvocation(repoDir, "", process.env).targetVersion, "", spelling);
    }

    const sharedBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-ext-"));
    try {
      fs.writeFileSync(
        path.join(sharedBaseDir, "base.toml"),
        'target-version = "py310"\n[lint]\nselect = ["I"]\n',
        "utf8",
      );
      for (const [extendSpec, customEnv] of [
        [`"$\{RUFF_BASE}/base.toml"`, { ...process.env, RUFF_BASE: sharedBaseDir }],
        ['"$RUFF_BASE/base.toml"', { ...process.env, RUFF_BASE: sharedBaseDir }],
        ['"~/base.toml"', { ...process.env, HOME: sharedBaseDir }],
      ]) {
        fs.writeFileSync(path.join(repoDir, "ruff.toml"), `extend = ${extendSpec}\n`, "utf8");
        assert.equal(resolveRuffInvocation(repoDir, "", customEnv).targetVersion, "", extendSpec);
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
    assert.equal(fromPyproject.configPath, path.join(repoDir, "pyproject.toml"));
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

const FORMATTED = 'x = {"a": 1}\n';
const UNFORMATTED = "x = {  'a':1 }\n";

function checkFormatFixture(t, { files, changes, ...options }) {
  const { dir, gitEnv } = initFixtureRepo(files);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(changes ?? {})) {
    fs.writeFileSync(path.join(dir, rel), content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir, env: gitEnv });
  const env = { ...gitEnv, ...options.env };
  const run = () =>
    runStaticAnalysisCheck({
      tool: "ruff",
      rootDir: dir,
      mode: options.mode ?? "enforcing",
      baseRef: changes ? "HEAD" : "",
      standardsDir: options.standardsDir ?? "",
      env,
    });
  return { dir, env, run };
}

const blockedRules = (result) => result.blockingFindings.map(({ file, code }) => `${file} ${code}`);

function runNamedFix({ message }, { dir, env }) {
  const [, command] = /Fix: run `([^`]+)`/u.exec(message) ?? [];
  assert.match(command, /\bformat\b.*\.py'$/u);
  execFileSync("bash", ["-c", command], { cwd: dir, env, stdio: "pipe" });
}

test("ruff reports an unformatted file as the rule format, and a formatted file passes", (t) => {
  const { run } = checkFormatFixture(t, {
    files: { "bad.py": UNFORMATTED, "good.py": FORMATTED },
  });
  assert.deepEqual(blockedRules(run()), ["bad.py format"]);
});

function notebook(...sources) {
  const cell = { cell_type: "code", metadata: {}, outputs: [], execution_count: null };
  const cells = sources.map((source) => ({ ...cell, source: [source] }));
  return JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5 });
}

test("ruff judges stubs and notebooks too", (t) => {
  const { run } = checkFormatFixture(t, {
    files: { "a.pyi": "x : int\n", "b.ipynb": notebook(UNFORMATTED) },
  });
  assert.deepEqual(new Set(blockedRules(run())), new Set(["a.pyi format", "b.ipynb format"]));
});

test("ruff names the cell of a notebook finding, and no line of the notebook file", (t) => {
  const { run } = checkFormatFixture(t, {
    files: { "a.ipynb": notebook("x = 1\nprint(missing)", "print(missing)") },
  });
  assert.deepEqual(
    run().blockingFindings.map(({ code, line, message }) => [code, line, message]),
    [
      ["F821", undefined, "cell 1, line 2: Undefined name `missing`"],
      ["F821", undefined, "cell 2, line 1: Undefined name `missing`"],
    ],
  );
});

test("the fix that the format finding names clears it, with the settings that judged the file", (t) => {
  const singleQuotes = '[format]\nquote-style = "single"\n';
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ruff-std-"));
  t.after(() => fs.rmSync(standardsDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(standardsDir, "ruff.toml"), singleQuotes);

  for (const { files, standards } of [
    { files: {} },
    { files: { "ruff.toml": singleQuotes } },
    {
      files: {
        "ruff.toml": singleQuotes,
        "pyproject.toml": '[project]\nrequires-python = ">=3.14"\n',
      },
    },
    { files: {}, standards: standardsDir },
  ]) {
    const fixture = checkFormatFixture(t, {
      files: {
        ...files,
        "app.py": `${UNFORMATTED}try:\n    pass\nexcept (OSError, ValueError):\n    pass\n`,
      },
      standardsDir: standards,
      env: standards ? { STANDARDS_DIR: standards } : {},
    });
    const [finding] = fixture.run().blockingFindings;
    assert.equal(finding.code, "format");
    runNamedFix(finding, fixture);
    assert.deepEqual(fixture.run().blockingFindings, []);
  }
});

test("the fix that the format finding names formats a file whose name the shell would split or expand", (t) => {
  const name = "it's $(touch injected);my file.py";
  const fixture = checkFormatFixture(t, { files: { [name]: UNFORMATTED } });
  const [finding] = fixture.run().blockingFindings;
  runNamedFix(finding, fixture);
  assert.deepEqual(fixture.run().blockingFindings, []);
  assert.equal(fs.existsSync(path.join(fixture.dir, "injected")), false);
});

test("ruff auto mode blocks a file that became unformatted, and not one that already was", (t) => {
  const { run } = checkFormatFixture(t, {
    files: {
      "old.py": UNFORMATTED,
      "edited.py": FORMATTED,
      "untouched.py": UNFORMATTED,
    },
    changes: {
      "old.py": `${UNFORMATTED}y  = 2\n`,
      "edited.py": UNFORMATTED,
      "new.py": UNFORMATTED,
    },
    mode: "auto",
  });
  const result = run();
  assert.deepEqual(blockedRules(result), ["edited.py format", "new.py format"]);
  assert.deepEqual(
    result.advisoryFindings.map(({ file }) => file),
    ["old.py"],
  );
});

test("ruff does not judge the format of a file that the config excludes from formatting", (t) => {
  const { run } = checkFormatFixture(t, {
    files: {
      "ruff.toml": '[format]\nexclude = ["quoted/**"]\n',
      "quoted/upstream.py": "print( missing )\n",
      "app.py": UNFORMATTED,
    },
  });
  assert.deepEqual(blockedRules(run()), ["quoted/upstream.py F821", "app.py format"]);
});

test("ruff passes when its config or its default excludes cover every scanned file", (t) => {
  for (const { files, changed } of [
    {
      files: { "ruff.toml": 'exclude = ["generated/**"]\n' },
      changed: "generated/a.py",
    },
    { files: {}, changed: "dist/release.py" },
  ]) {
    for (const mode of ["auto", "enforcing"]) {
      const { run } = checkFormatFixture(t, {
        files: { ...files, [changed]: FORMATTED },
        changes: { [changed]: UNFORMATTED },
        mode,
      });
      assert.equal(run().ok, true, `${mode} ${changed}`);
    }
  }
});

test("a disabled ruff toggle also turns the format pass off", (t) => {
  const { run } = checkFormatFixture(t, {
    files: { "app.py": UNFORMATTED },
    env: { STATIC_ANALYSIS_ENABLED_RUFF: "false" },
  });
  assert.equal(run(), undefined);
});

test("ruff reports a syntax error once, not again from the format pass", (t) => {
  const { run } = checkFormatFixture(t, { files: { "app.py": "def (\n" } });
  const findings = run().blockingFindings.map(
    ({ code, line, message }) => `${code} ${String(line)} ${message}`,
  );
  assert.ok(findings.some((finding) => finding.startsWith("invalid-syntax 1")));
  assert.deepEqual(findings, [...new Set(findings)]);
});

test("ruff reports an unreadable file once, whichever pass sees it", (t) => {
  const unreadable = Buffer.from([0x78, 0xff]);
  for (const { files, expected, name = "app.py" } of [
    { files: {}, expected: ["app.py E902"] },
    { files: {}, name: "app.ipynb", expected: ["app.ipynb invalid-syntax"] },
    {
      files: { "ruff.toml": '[lint]\nselect = ["I"]\n' },
      expected: ["app.py io"],
    },
  ]) {
    const { run } = checkFormatFixture(t, {
      files: { ...files, [name]: unreadable },
    });
    assert.deepEqual(blockedRules(run()), expected);
  }
});

test("ruff auto mode passes a change that repairs a syntax error on the base", (t) => {
  const { run } = checkFormatFixture(t, {
    files: { "app.py": "def (\n" },
    changes: { "app.py": FORMATTED },
    mode: "auto",
  });
  assert.equal(run().ok, true);
});
