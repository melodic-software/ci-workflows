import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  parseRequestedTools,
  resolveGitBaseRef,
  runStaticAnalysisBatch,
  runStaticAnalysisCheck,
} from "./run.mjs";

const EMPTY_GIT_CONFIG = path.join(os.tmpdir(), `sa-empty-gitconfig-${String(process.pid)}`);

before(() => {
  fs.writeFileSync(EMPTY_GIT_CONFIG, "", "utf8");
});

after(() => {
  fs.rmSync(EMPTY_GIT_CONFIG, { force: true });
});

/**
 * Initialize a minimal git repo with one base commit and return its directory path.
 * @param {Record<string, string>} files
 */
function createGitFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-test-"));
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
    fs.writeFileSync(path.join(dir, "ruff.toml"), '[lint]\nselect = ["E", "F"]\n');
    fs.writeFileSync(path.join(dir, "scripts", "app.py"), "import os\n\nX = 1\n");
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

test("vulture reads .github and names that only resemble a skipped folder", (t) => {
  const { dir } = createGitFixture({
    ".github/scripts/tool.py": "import os\n",
    "scripts/vendor_list.py": "import os\n",
    "fixtures/sample.py": "import os\n",
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { blockingFindings } = runStaticAnalysisCheck({
    tool: "vulture",
    rootDir: dir,
    mode: "enforcing",
  });
  assert.deepEqual(blockingFindings.map(({ file }) => file).sort(), [
    ".github/scripts/tool.py",
    "scripts/vendor_list.py",
  ]);
});

test("scanner crashes and invalid output fail closed instead of passing with 0 findings", () => {
  const { dir } = createGitFixture({
    "scripts/app.py": "def ok():\n    return 1\n",
  });
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-fakebin-"));
  try {
    const fakeRuff = path.join(fakeBinDir, "ruff");
    fs.writeFileSync(fakeRuff, "#!/usr/bin/env bash\necho 'boom' >&2\nexit 2\n", {
      mode: 0o755,
    });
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
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-npmbin-"));
  const fakeRunnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-rtemp-"));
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
    delete isolatedEnv.AUTOMATION_SA_TOOLS_CACHE_DIR;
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
  assert.deepEqual(parseRequestedTools(["--tools=osv-scanner,biome,ruff,knip,vulture"], {}), [
    "osv-scanner",
    "biome",
    "ruff",
    "knip",
    "vulture",
  ]);
  assert.deepEqual(parseRequestedTools([], { STATIC_ANALYSIS_TOOL: "biome" }), ["biome"]);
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
    assert.deepEqual(batch.orderedTools, ["osv-scanner", "biome", "ruff", "knip", "vulture"]);
    assert.equal(batch.resultsByTool["osv-scanner"].skipped, true);
    assert.equal(batch.resultsByTool.knip.skipped, true);
    assert.equal(batch.resultsByTool.biome.ok, true);
    assert.equal(batch.resultsByTool.ruff.ok, true);
    assert.equal(batch.resultsByTool.vulture.ok, true);
    assert.equal(batch.snapshot?.resolvedBaseRef, "HEAD");

    const cliPath = path.join(import.meta.dirname, "run.mjs");
    execFileSync(process.execPath, [cliPath, "--tools=osv-scanner,biome,ruff,knip,vulture"], {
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
    });
    const ghOutput = fs.readFileSync(outFile, "utf8");
    assert.match(ghOutput, /^osv-scanner-outcome=skipped$/mu);
    assert.ok(
      fs
        .readFileSync(summaryFile, "utf8")
        .includes(batch.resultsByTool["osv-scanner"].report.summary),
    );
    assert.match(ghOutput, /^biome-outcome=success$/mu);
    assert.match(ghOutput, /^ruff-outcome=success$/mu);
    assert.match(ghOutput, /^knip-outcome=skipped$/mu);
    assert.match(ghOutput, /^vulture-outcome=success$/mu);
    assert.match(ghOutput, /^ast-grep-outcome=skipped$/mu);
    assert.match(ghOutput, /^golangci-outcome=skipped$/mu);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveTrustedNpmBinary serializes concurrent multi-process installs and publishes atomically", async () => {
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-race-bin-"));
  const fakeRunnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-race-rtemp-"));
  const installCountFile = path.join(fakeRunnerTemp, "install-count.txt");
  try {
    const fakeBiomeScript = [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "if (!fs.existsSync(path.resolve(__dirname, '..', 'pkg-payload.txt'))) {",
      "  process.stderr.write('missing payload\\n');",
      "  process.exit(1);",
      "}",
      "console.log('ready');",
      "",
    ].join("\n");
    const fakeNpm = path.join(fakeBinDir, "npm");
    fs.writeFileSync(
      fakeNpm,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const prefixIdx = process.argv.indexOf("--prefix");
const prefixDir = prefixIdx >= 0 ? process.argv[prefixIdx + 1] : process.cwd();
fs.appendFileSync(${JSON.stringify(installCountFile)}, "1\\n", "utf8");
const binPath = path.join(prefixDir, "node_modules", ".bin", "biome");
const payloadPath = path.join(prefixDir, "node_modules", "pkg-payload.txt");
fs.mkdirSync(path.dirname(binPath), { recursive: true });
fs.writeFileSync(binPath, ${JSON.stringify(fakeBiomeScript)}, { mode: 0o755 });
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
fs.writeFileSync(payloadPath, "ok\\n", "utf8");
`,
      { mode: 0o755 },
    );
    const provisionerUrl = pathToFileURL(
      path.join(import.meta.dirname, "tools", "npm-provisioner.mjs"),
    ).href;
    const nodeDir = path.dirname(process.execPath);
    const workerEnv = {
      ...process.env,
      RUNNER_TEMP: fakeRunnerTemp,
      PATH: `${fakeBinDir}:${nodeDir}:/usr/bin:/bin`,
    };
    delete workerEnv.AUTOMATION_SA_TOOLS_CACHE_DIR;
    const workerScript = `
      import { execFileSync } from "node:child_process";
      import { resolveTrustedNpmBinary } from ${JSON.stringify(provisionerUrl)};
      const cmd = resolveTrustedNpmBinary("biome", "@biomejs/biome@2.6.9", process.env);
      const out = execFileSync(cmd[0], [], { env: process.env, encoding: "utf8" }).trim();
      console.log(JSON.stringify({ bin: cmd[0], out }));
    `;
    const [r1, r2] = await Promise.all([
      execFileAsync(process.execPath, ["--input-type=module", "-e", workerScript], {
        env: workerEnv,
      }),
      execFileAsync(process.execPath, ["--input-type=module", "-e", workerScript], {
        env: workerEnv,
      }),
    ]);
    assert.equal(JSON.parse(r1.stdout).out, "ready");
    assert.equal(JSON.parse(r2.stdout).out, "ready");
    const installs = fs.readFileSync(installCountFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(installs.length, 1);
  } finally {
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
    fs.rmSync(fakeRunnerTemp, { recursive: true, force: true });
  }
});

/**
 * Pack a stand-in `vitest` into a private npm cache so `npm ci --prefer-offline` installs it
 * from a lockfile entry that names the public registry tarball.
 * @param {string} workDir
 */
function seedOfflineVitest(workDir) {
  const srcDir = path.join(workDir, "vitest-src");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(
    path.join(srcDir, "package.json"),
    JSON.stringify({
      name: "vitest",
      version: "0.0.1-fixture",
      type: "module",
      exports: "./index.mjs",
    }),
  );
  fs.writeFileSync(path.join(srcDir, "index.mjs"), "export const it = () => undefined;\n");
  const packed = execFileSync("npm", ["pack", "--json", "--pack-destination", workDir], {
    cwd: srcDir,
    encoding: "utf8",
  });
  const tarball = path.join(workDir, JSON.parse(packed)[0].filename);
  const cacheDir = path.join(workDir, "sa-deps-npm-cache");
  execFileSync("npm", ["cache", "add", tarball, "--cache", cacheDir], {
    stdio: "ignore",
  });
  const digest = createHash("sha512").update(fs.readFileSync(tarball)).digest("base64");
  return { cacheDir, integrity: `sha512-${digest}` };
}

test("biome resolves a new test file's imports from the dependencies of the package it touches", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-deps-work-"));
  const { integrity } = seedOfflineVitest(workDir);
  /** @param {string} resolved */
  const lockFor = (resolved) =>
    JSON.stringify({
      name: "fixture-pkg",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": {
          name: "fixture-pkg",
          devDependencies: { vitest: "0.0.1-fixture" },
        },
        "node_modules/vitest": {
          version: "0.0.1-fixture",
          resolved,
          integrity,
          dev: true,
        },
      },
    });
  /**
   * @param {string} lock
   * @param {string} [headManifest] a `pkg/package.json` the change writes over the base one
   * @param {boolean} [brokenLink] start with a `pkg/node_modules` link to a missing directory
   * @param {string} [baseRef] the base ref the check compares against
   * @param {string} [defaultBranch] the repository's default branch from the event context
   */
  const run = (
    lock,
    headManifest,
    brokenLink = false,
    baseRef = "main",
    defaultBranch = "main",
  ) => {
    const { dir, gitEnv } = createGitFixture({
      "biome.json": JSON.stringify({
        root: true,
        assist: { enabled: false },
        formatter: { enabled: false },
        linter: {
          enabled: true,
          rules: {
            recommended: false,
            correctness: { noUnresolvedImports: "error" },
          },
        },
      }),
      "pkg/package.json": JSON.stringify({
        name: "fixture-pkg",
        private: true,
        type: "module",
        devDependencies: { vitest: "0.0.1-fixture" },
      }),
      "pkg/package-lock.json": lock,
      "pkg/src/lib.mjs": "export const one = 1;\n",
    });
    try {
      fs.writeFileSync(
        path.join(dir, "pkg", "src", "lib.test.mjs"),
        'import { it } from "vitest";\nimport { one } from "./lib.mjs";\nit("one", () => one);\n',
      );
      if (headManifest !== undefined) {
        fs.writeFileSync(path.join(dir, "pkg", "package.json"), headManifest);
      }
      execFileSync("git", ["add", "pkg"], {
        cwd: dir,
        env: gitEnv,
      });
      if (brokenLink) {
        fs.symlinkSync(path.join(dir, "pkg", "missing"), path.join(dir, "pkg", "node_modules"));
      }
      const result = runStaticAnalysisCheck({
        tool: "biome",
        rootDir: dir,
        mode: "auto",
        baseRef,
        env: {
          ...gitEnv,
          STATIC_ANALYSIS_DEFAULT_BRANCH: defaultBranch,
          npm_config_cache: path.join(workDir, "ignored-npm-cache"),
          npm_config_prefer_offline: "true",
          RUNNER_TEMP: workDir,
        },
      });
      assert.equal(
        fs.lstatSync(path.join(dir, "pkg", "node_modules"), {
          throwIfNoEntry: false,
        }),
        undefined,
      );
      return result;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    const installed = run(
      lockFor("https://registry.npmjs.org/vitest/-/vitest-0.0.1-fixture.tgz"),
      undefined,
      process.platform !== "win32",
    );
    assert.equal(installed.ok, true);
    assert.equal(installed.blockingFindings.length, 0);

    const edited = run(
      lockFor("https://registry.npmjs.org/vitest/-/vitest-0.0.1-fixture.tgz"),
      JSON.stringify({
        name: "fixture-pkg",
        private: true,
        type: "module",
        devDependencies: { vitest: "git+https://example.invalid/vitest.git" },
      }),
    );
    assert.equal(edited.ok, false);
    assert.ok(edited.blockingFindings.some((f) => f.file === "pkg/src/lib.test.mjs"));

    const registryLock = lockFor("https://registry.npmjs.org/vitest/-/vitest-0.0.1-fixture.tgz");
    for (const [baseRef, defaultBranch] of [
      ["HEAD", "main"],
      ["main", "trunk"],
    ]) {
      const otherBase = run(registryLock, undefined, false, baseRef, defaultBranch);
      assert.equal(otherBase.ok, false, `${baseRef} vs ${defaultBranch}`);
    }

    const refused = run(lockFor("https://example.invalid/vitest-0.0.1-fixture.tgz"));
    assert.equal(refused.ok, false);
    assert.ok(refused.blockingFindings.some((f) => f.file === "pkg/src/lib.test.mjs"));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("runStaticAnalysisBatch absorbs automation.json staticAnalysis config and detectResults skips", () => {
  const { dir } = createGitFixture({
    "README.md": "# fixture\n",
    Dockerfile: "FROM alpine:3.20\n",
    "app.py": "x = 1\n",
    "cfg.yaml": "a: 1\n",
    "cfg.toml": "a = 1\n",
    "automation.json": JSON.stringify({
      schemaVersion: 1,
      checks: {
        staticAnalysis: {
          mode: "advisory",
          tools: {
            ty: { enabled: false },
            tombi: { mode: "enforcing" },
          },
        },
      },
    }),
  });
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-batch-std-"));
  fs.writeFileSync(path.join(standardsDir, ".yamllint.yaml"), "rules: {}\n");
  try {
    const batch = runStaticAnalysisBatch({
      tools: ["ty", "hadolint", "yamllint", "tombi"],
      rootDir: dir,
      standardsDir,
      configPath: "automation.json",
      detectResults: JSON.stringify({ hadolint: "false" }),
    });
    assert.equal(batch.ok, true);
    assert.deepEqual(batch.orderedTools, ["yamllint", "tombi"]);
    assert.equal(batch.resultsByTool.ty, undefined);
    assert.equal(batch.resultsByTool.hadolint, undefined);
    assert.equal(batch.resultsByTool.yamllint.mode, "advisory");
    assert.equal(batch.resultsByTool.tombi.mode, "enforcing");

    const allSkipped = runStaticAnalysisBatch({
      tools: ["ty", "hadolint"],
      rootDir: dir,
      configPath: "automation.json",
      detectResults: JSON.stringify({ hadolint: "false" }),
    });
    assert.equal(allSkipped.ok, true);
    assert.deepEqual(allSkipped.orderedTools, []);

    const probeOut = path.join(dir, "probe-output");
    fs.writeFileSync(probeOut, "", "utf8");
    const probeScript = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "probe-tools.sh",
    );
    execFileSync("bash", [probeScript], {
      cwd: dir,
      env: {
        ...process.env,
        RUNNER_OS: "Linux",
        RUNNER_ARCH: "X64",
        GITHUB_OUTPUT: probeOut,
        TOOLS_LIST: "biome,ruff,ty,hadolint,yamllint,tombi",
        CONFIG_PATH: "automation.json",
        DETECT_RESULTS: JSON.stringify({
          biome: "false",
          ruff: "false",
          hadolint: "false",
          yamllint: "false",
          tombi: "false",
        }),
      },
    });
    const probeText = fs.readFileSync(probeOut, "utf8");
    assert.match(probeText, /^needs-standards=false$/mu);
    assert.match(probeText, /^needs-uv=false$/mu);
    assert.match(probeText, /^needs-golangci=false$/mu);
    assert.match(probeText, /^needs-hadolint=false$/mu);

    const overrideOut = path.join(dir, "probe-override");
    fs.writeFileSync(overrideOut, "", "utf8");
    execFileSync("bash", [probeScript], {
      cwd: dir,
      env: {
        ...process.env,
        RUNNER_OS: "Linux",
        RUNNER_ARCH: "X64",
        GITHUB_OUTPUT: overrideOut,
        TOOLS_LIST: "ty,hadolint,yamllint,tombi",
        CONFIG_PATH: "automation.json",
        OPTIONS_JSON: JSON.stringify({
          "ty-enabled": "true",
          "hadolint-enabled": "false",
          "yamllint-enabled": "false",
          "tombi-enabled": "false",
        }),
      },
    });
    const overrideText = fs.readFileSync(overrideOut, "utf8");
    assert.match(overrideText, /^needs-standards=true$/mu);

    const cliOut = path.join(dir, "cli-out");
    fs.writeFileSync(cliOut, "", "utf8");
    const runScript = path.join(import.meta.dirname, "run.mjs");
    execFileSync(process.execPath, [runScript], {
      cwd: dir,
      env: {
        ...process.env,
        STATIC_ANALYSIS_TOOL: "ty",
        ROOT_DIR: dir,
        CONFIG_PATH: "automation.json",
        GITHUB_OUTPUT: cliOut,
        OPTIONS_JSON: JSON.stringify({ "ty-enabled": "true" }),
      },
    });
    const cliText = fs.readFileSync(cliOut, "utf8");
    assert.match(cliText, /^ty-outcome=success$/mu);
  } finally {
    fs.rmSync(standardsDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("probe-tools.sh requests on-demand Go only when golangci is active, go.mod exists, and go is missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-probe-go-"));
  const noGoBinDir = path.join(dir, "no-go-bin");
  const fakeBinDir = path.join(dir, "fake-bin");
  const probeScript = path.join(import.meta.dirname, "probe-tools.sh");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: EMPTY_GIT_CONFIG,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const resolveBinary = (name) =>
    execFileSync("bash", ["-c", 'command -v "$1"', "_", name], {
      encoding: "utf8",
    }).trim();
  fs.mkdirSync(noGoBinDir, { recursive: true });
  const bashBin = resolveBinary("bash");
  fs.symlinkSync(process.execPath, path.join(noGoBinDir, "node"));
  for (const name of ["bash", "dirname", "git", "grep"]) {
    fs.symlinkSync(resolveBinary(name), path.join(noGoBinDir, name));
  }
  const runProbe = (envOverrides) => {
    const outFile = path.join(dir, "probe-out");
    fs.writeFileSync(outFile, "", "utf8");
    execFileSync(bashBin, [probeScript], {
      cwd: dir,
      env: {
        ...gitEnv,
        RUNNER_OS: "Linux",
        RUNNER_ARCH: "X64",
        GITHUB_OUTPUT: outFile,
        TOOLS_LIST: "golangci",
        ...envOverrides,
      },
    });
    return fs.readFileSync(outFile, "utf8");
  };

  try {
    execFileSync("git", ["init", "-q"], { cwd: dir, env: gitEnv });
    fs.mkdirSync(path.join(dir, "tools", "statusline"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tools", "statusline", "go.mod"),
      "module example.com/statusline\n\ngo 1.24.0\n",
    );
    execFileSync("git", ["add", "tools/statusline/go.mod"], {
      cwd: dir,
      env: gitEnv,
    });

    const missingGo = runProbe({ PATH: noGoBinDir });
    assert.match(missingGo, /^needs-go=true$/mu);
    assert.match(missingGo, /^go-mod-path=tools\/statusline\/go\.mod$/mu);

    const skippedByDetect = runProbe({
      PATH: noGoBinDir,
      DETECT_RESULTS: JSON.stringify({ golangci: "false" }),
    });
    assert.match(skippedByDetect, /^needs-go=false$/mu);
    assert.match(skippedByDetect, /^go-mod-path=$/mu);

    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeGo = path.join(fakeBinDir, "go");
    fs.writeFileSync(fakeGo, "#!/usr/bin/env bash\nexit 0\n");
    fs.chmodSync(fakeGo, 0o755);
    const preinstalledGo = runProbe({
      PATH: `${fakeBinDir}${path.delimiter}${noGoBinDir}`,
    });
    assert.match(preinstalledGo, /^needs-go=false$/mu);
    assert.match(preinstalledGo, /^go-mod-path=$/mu);

    const moduleBlob = execFileSync("git", ["rev-parse", ":tools/statusline/go.mod"], {
      cwd: dir,
      env: gitEnv,
      encoding: "utf8",
    }).trim();
    const moreModulesThanAPipeHolds = Array.from(
      { length: 6000 },
      (_, index) =>
        `100644 ${moduleBlob}\tmodules/service-${String(index).padStart(4, "0")}/go.mod\n`,
    ).join("");
    execFileSync("git", ["update-index", "--add", "--index-info"], {
      cwd: dir,
      env: gitEnv,
      input: moreModulesThanAPipeHolds,
    });
    const firstOfMany = runProbe({ PATH: noGoBinDir });
    assert.match(firstOfMany, /^needs-go=true$/mu);
    assert.match(firstOfMany, /^go-mod-path=modules\/service-0000\/go\.mod$/mu);

    fs.writeFileSync(path.join(dir, "go.mod"), "module example.com/root\n\ngo 1.24.0\n");
    execFileSync("git", ["add", "go.mod"], { cwd: dir, env: gitEnv });
    const prefersRoot = runProbe({ PATH: noGoBinDir });
    assert.match(prefersRoot, /^needs-go=true$/mu);
    assert.match(prefersRoot, /^go-mod-path=go\.mod$/mu);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
