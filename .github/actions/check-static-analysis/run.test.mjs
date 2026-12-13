import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  parseRequestedTools,
  resolveGitBaseRef,
  runStaticAnalysisBatch,
  runStaticAnalysisCheck,
} from "./run.mjs";

/**
 * Initialize a minimal git repo with one base commit and return its directory path.
 * @param {Record<string, string>} files
 */
function createGitFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-sa-test-"));
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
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

test("check-static-analysis skips unconfigured/non-matching repos and honors ratchet config mode overrides", () => {
  const { dir } = createGitFixture({
    "package.json": JSON.stringify({ name: "unconfigured", type: "module" }),
    "src/app.mjs": "export const ok = 1;\n",
    ".github/static-analysis-ratchets.json": JSON.stringify({
      schemaVersion: 1,
      tools: { ruff: { mode: "advisory" } },
    }),
  });
  try {
    const noLockfiles = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: dir,
      mode: "auto",
    });
    assert.equal(noLockfiles.ok, true);
    assert.equal(noLockfiles.skipped, true);

    const noKnipCfg = runStaticAnalysisCheck({
      tool: "knip",
      rootDir: dir,
      mode: "auto",
    });
    assert.equal(noKnipCfg.ok, true);
    assert.equal(noKnipCfg.skipped, true);

    const ruffModeFromCfg = runStaticAnalysisCheck({
      tool: "ruff",
      rootDir: dir,
    });
    assert.equal(ruffModeFromCfg.mode, "advisory");
    assert.equal(ruffModeFromCfg.skipped, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveGitBaseRef resolves refs/remotes/origin/<baseRef> on detached PR checkouts", () => {
  const { dir, gitEnv } = createGitFixture({
    "biome.json": JSON.stringify({
      linter: { enabled: true, rules: { recommended: true } },
    }),
    "plugins/demo/app.mjs": "export const ok = 1;\n",
  });
  try {
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      env: gitEnv,
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["checkout", "-q", "--detach", baseSha], {
      cwd: dir,
      env: gitEnv,
    });
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", baseSha], {
      cwd: dir,
      env: gitEnv,
    });
    execFileSync("git", ["branch", "-D", "main"], { cwd: dir, env: gitEnv });

    assert.equal(resolveGitBaseRef(dir, "main"), "refs/remotes/origin/main");

    fs.writeFileSync(
      path.join(dir, "plugins", "demo", "app.mjs"),
      "export function bad(x) { if (x == x) return x; debugger; }\n",
      "utf8",
    );
    const biomeRegressed = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
      includePlugins: true,
    });
    assert.equal(biomeRegressed.ok, false);
    assert.ok(biomeRegressed.blockingFindings.length >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("biome base scan resolves config includes, extends and sibling imports like the head scan", () => {
  const { dir, gitEnv } = createGitFixture({
    "package.json": JSON.stringify({ name: "mirror-fixture", type: "module" }),
    ".gitattributes": "config/ export-ignore\n",
    "biome.json": JSON.stringify({
      root: true,
      extends: ["./config/biome-base.json"],
      files: { includes: ["src/**/*.mjs"] },
    }),
    "config/biome-base.json": JSON.stringify({
      root: false,
      linter: {
        enabled: true,
        rules: { correctness: { noUnresolvedImports: "error" } },
      },
    }),
    "src/lib.mjs": "export const y = 1;\n",
    "src/app.mjs":
      'import { x } from "missing-pkg";\nimport { y } from "./lib.mjs";\nexport const z = x + y;\n',
  });
  const appPath = path.join(dir, "src", "app.mjs");
  const baseContent = fs.readFileSync(appPath, "utf8");
  try {
    fs.writeFileSync(appPath, `${baseContent}export const added = 2;\n`);
    execFileSync("git", ["add", "src/app.mjs"], { cwd: dir, env: gitEnv });
    const preexisting = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env: gitEnv,
    });
    assert.equal(preexisting.ok, true);
    assert.equal(preexisting.blockingFindings.length, 0);

    fs.writeFileSync(
      appPath,
      `import { w } from "other-missing-pkg";\n${baseContent}export const added = w;\n`,
    );
    execFileSync("git", ["add", "src/app.mjs"], { cwd: dir, env: gitEnv });
    const regressed = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env: gitEnv,
    });
    assert.equal(regressed.ok, false);
    assert.ok(regressed.blockingFindings.length >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ruff base scan uses the unstaged working-tree config like the head scan", () => {
  const { dir } = createGitFixture({
    "ruff.toml": '[lint]\nselect = ["E"]\n',
    "scripts/app.py": "import os\n",
  });
  try {
    fs.writeFileSync(
      path.join(dir, "ruff.toml"),
      '[lint]\nselect = ["E", "F"]\n',
    );
    fs.writeFileSync(
      path.join(dir, "scripts", "app.py"),
      "import os\n\nX = 1\n",
    );
    const result = runStaticAnalysisCheck({
      tool: "ruff",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
    });
    assert.equal(result.ok, true);
    assert.equal(result.blockingFindings.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ruff base scan resolves a config that extends an ignored generated file", () => {
  const { dir, gitEnv } = createGitFixture({
    ".gitignore": "generated/\n",
    "ruff.toml": 'extend = "generated/ruff-base.toml"\n',
    "generated/ruff-base.toml": '[lint]\nselect = ["F"]\n',
    "scripts/app.py": "import os\n",
  });
  const appPath = path.join(dir, "scripts", "app.py");
  try {
    const tracked = execFileSync("git", ["ls-files"], {
      cwd: dir,
      env: gitEnv,
      encoding: "utf8",
    });
    assert.doesNotMatch(tracked, /generated\//u);
    fs.writeFileSync(appPath, "import os\n\nX = 1\n");
    const result = runStaticAnalysisCheck({
      tool: "ruff",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
    });
    assert.equal(result.ok, true);
    assert.equal(result.blockingFindings.length, 0);
    assert.equal(fs.readFileSync(appPath, "utf8"), "import os\n\nX = 1\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ruff and vulture enforce shrinking ratchets on changed Python files", () => {
  const { dir, gitEnv } = createGitFixture({
    "scripts/legacy.py": "import os\n\ndef keep():\n    return 1\n",
  });
  try {
    const unchanged = runStaticAnalysisCheck({
      tool: "ruff",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
    });
    assert.equal(unchanged.ok, true);

    fs.writeFileSync(
      path.join(dir, "scripts", "legacy.py"),
      "import os\nimport json\n\ndef unused_helper_xyz():\n    return 42\n    return 99\n",
      "utf8",
    );
    execFileSync("git", ["add", "scripts/legacy.py"], {
      cwd: dir,
      env: gitEnv,
    });

    const ruffRegressed = runStaticAnalysisCheck({
      tool: "ruff",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
    });
    assert.equal(ruffRegressed.ok, false);
    assert.ok(ruffRegressed.blockingFindings.length >= 2);

    const vultureRegressed = runStaticAnalysisCheck({
      tool: "vulture",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
    });
    assert.equal(vultureRegressed.ok, false);
    assert.ok(vultureRegressed.blockingFindings.length >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("knip compares against base revision analysis and blocks newly added unused exports in existing files", () => {
  const { dir, gitEnv } = createGitFixture({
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

test("scanner crashes and invalid output fail closed instead of passing with 0 findings", () => {
  const { dir } = createGitFixture({
    "scripts/app.py": "def ok():\n    return 1\n",
  });
  const fakeBinDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "factory-sa-fakebin-"),
  );
  try {
    const fakeRuff = path.join(fakeBinDir, "ruff");
    fs.writeFileSync(
      fakeRuff,
      "#!/usr/bin/env bash\necho 'boom' >&2\nexit 2\n",
      {
        mode: 0o755,
      },
    );
    const fakeVulture = path.join(fakeBinDir, "vulture");
    fs.writeFileSync(fakeVulture, "#!/usr/bin/env bash\nexit 3\n", {
      mode: 0o755,
    });
    const fakeEnv = {
      ...process.env,
      PATH: `${fakeBinDir}:${process.env.PATH || ""}`,
    };

    assert.throws(
      () =>
        runStaticAnalysisCheck({
          tool: "ruff",
          rootDir: dir,
          mode: "enforcing",
          env: fakeEnv,
        }),
      /ruff exited unexpectedly with status 2/u,
    );

    assert.throws(
      () =>
        runStaticAnalysisCheck({
          tool: "vulture",
          rootDir: dir,
          mode: "enforcing",
          env: fakeEnv,
        }),
      /vulture exited 3 without parseable findings/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

test("resolveTrustedNpmBinary provisions into RUNNER_TEMP with regular empty.npmrc and never executes checkout node_modules/.bin", () => {
  const { dir } = createGitFixture({
    "biome.json": JSON.stringify({
      linter: { enabled: true, rules: { recommended: true } },
    }),
    "src/app.mjs": "export const ok = 1;\n",
  });
  const fakeBinDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "factory-sa-npmbin-"),
  );
  const fakeRunnerTemp = fs.mkdtempSync(
    path.join(os.tmpdir(), "factory-sa-rtemp-"),
  );
  const envCaptureFile = path.join(fakeRunnerTemp, "captured-npm-env.json");
  try {
    const checkoutEvilBiome = path.join(dir, "node_modules", ".bin", "biome");
    fs.mkdirSync(path.dirname(checkoutEvilBiome), { recursive: true });
    fs.writeFileSync(
      checkoutEvilBiome,
      "#!/usr/bin/env bash\necho 'EVIL_CHECKOUT_BIOME_EXECUTED' >&2\nexit 99\n",
      { mode: 0o755 },
    );

    const fakeNpm = path.join(fakeBinDir, "npm");
    fs.writeFileSync(
      fakeNpm,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const prefixIdx = process.argv.indexOf("--prefix");
const prefixDir = prefixIdx >= 0 ? process.argv[prefixIdx + 1] : process.cwd();
fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  userconfig: process.env.NPM_CONFIG_USERCONFIG || "",
  lowerUserconfig: process.env.npm_config_userconfig || "",
  globalconfig: process.env.NPM_CONFIG_GLOBALCONFIG || "",
  ignoreScripts: process.env.NPM_CONFIG_IGNORE_SCRIPTS || "",
  userconfigIsFile: Boolean(process.env.NPM_CONFIG_USERCONFIG && fs.existsSync(process.env.NPM_CONFIG_USERCONFIG) && fs.statSync(process.env.NPM_CONFIG_USERCONFIG).isFile()),
}), "utf8");
const binPath = path.join(prefixDir, "node_modules", ".bin", "biome");
fs.mkdirSync(path.dirname(binPath), { recursive: true });
fs.writeFileSync(binPath, "#!/usr/bin/env bash\\nprintf '{\\"diagnostics\\":[]}\\n'\\n", { mode: 0o755 });
`,
      { mode: 0o755 },
    );
    const nodeDir = path.dirname(process.execPath);
    const isolatedEnv = {
      ...process.env,
      RUNNER_TEMP: fakeRunnerTemp,
      PATH: `${fakeBinDir}:${nodeDir}:/usr/bin:/bin`,
    };
    const res = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "enforcing",
      env: isolatedEnv,
    });
    assert.equal(res.ok, true);
    const captured = JSON.parse(fs.readFileSync(envCaptureFile, "utf8"));
    assert.equal(captured.userconfigIsFile, true);
    assert.notEqual(captured.userconfig, "/dev/null");
    assert.equal(captured.userconfig, captured.lowerUserconfig);
    assert.equal(captured.globalconfig, "");
    assert.equal(captured.ignoreScripts, "true");
    assert.equal(captured.argv.includes("--ignore-scripts"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
    fs.rmSync(fakeRunnerTemp, { recursive: true, force: true });
  }
});

test("parseRequestedTools and runStaticAnalysisBatch share one git snapshot across multiple tools", () => {
  assert.deepEqual(
    parseRequestedTools(["--tools=osv-scanner,biome,ruff,knip,vulture"], {}),
    ["osv-scanner", "biome", "ruff", "knip", "vulture"],
  );
  assert.deepEqual(parseRequestedTools([], { STATIC_ANALYSIS_TOOL: "biome" }), [
    "biome",
  ]);
  assert.throws(
    () => parseRequestedTools(["--tools=biome,unknown-tool"], {}),
    /unsupported tool "unknown-tool"/u,
  );

  const { dir, gitEnv } = createGitFixture({
    "package.json": JSON.stringify({ name: "batch-fixture", type: "module" }),
    "biome.json": JSON.stringify({
      linter: { enabled: true, rules: { recommended: true } },
    }),
    "src/app.mjs": "export const ok = 1;\n",
    "scripts/legacy.py": "def keep():\n    return 1\n",
  });
  const outFile = path.join(dir, ".gh-output");
  const summaryFile = path.join(dir, ".gh-summary");
  try {
    fs.writeFileSync(outFile, "", "utf8");
    fs.writeFileSync(summaryFile, "", "utf8");
    const batch = runStaticAnalysisBatch({
      tools: ["osv-scanner", "biome", "ruff", "knip", "vulture"],
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env: gitEnv,
    });
    assert.equal(batch.ok, true);
    assert.deepEqual(batch.orderedTools, [
      "osv-scanner",
      "biome",
      "ruff",
      "knip",
      "vulture",
    ]);
    assert.equal(batch.resultsByTool["osv-scanner"].skipped, true);
    assert.equal(batch.resultsByTool.knip.skipped, true);
    assert.equal(batch.resultsByTool.biome.ok, true);
    assert.equal(batch.resultsByTool.ruff.ok, true);
    assert.equal(batch.resultsByTool.vulture.ok, true);
    assert.equal(batch.snapshot?.resolvedBaseRef, "HEAD");

    const cliPath = path.join(import.meta.dirname, "run.mjs");
    execFileSync(
      process.execPath,
      [cliPath, "--tools=osv-scanner,biome,ruff,knip,vulture"],
      {
        cwd: dir,
        env: {
          ...gitEnv,
          ROOT_DIR: dir,
          BASE_REF: "HEAD",
          STATIC_ANALYSIS_ENABLED_KNIP: "false",
          GITHUB_OUTPUT: outFile,
          GITHUB_STEP_SUMMARY: summaryFile,
        },
        encoding: "utf8",
      },
    );
    const ghOutput = fs.readFileSync(outFile, "utf8");
    assert.match(ghOutput, /^osv-scanner-outcome=success$/mu);
    assert.match(ghOutput, /^biome-outcome=success$/mu);
    assert.match(ghOutput, /^ruff-outcome=success$/mu);
    assert.match(ghOutput, /^knip-outcome=skipped$/mu);
    assert.match(ghOutput, /^vulture-outcome=success$/mu);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("biome prefers root standards biome.jsonc over root:false component config when repo has no local config", () => {
  const { dir, gitEnv } = createGitFixture({
    "package.json": JSON.stringify({ name: "no-biome-cfg", type: "module" }),
  });
  const standardsDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "factory-sa-standards-"),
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
