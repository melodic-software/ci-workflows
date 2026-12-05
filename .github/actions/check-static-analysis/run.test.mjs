import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolveGitBaseRef, runStaticAnalysisCheck } from "./run.mjs";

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
