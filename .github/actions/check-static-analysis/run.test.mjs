import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { runStaticAnalysisCheck } from "./run.mjs";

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

test("check-static-analysis skips repos without matching files and enforces shrinking ratchets for biome, ruff, and vulture", () => {
  const { dir, gitEnv } = createGitFixture({
    "biome.json": JSON.stringify({
      linter: { enabled: true, rules: { recommended: true } },
    }),
    "plugins/demo/app.mjs": "export const ok = 1;\n",
    "scripts/legacy.py": "import os\n\ndef keep():\n    return 1\n",
  });

  try {
    const noLockfiles = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: dir,
      mode: "auto",
    });
    assert.equal(noLockfiles.ok, true);
    assert.equal(noLockfiles.skipped, true);

    const noPkgKnip = runStaticAnalysisCheck({
      tool: "knip",
      rootDir: dir,
      mode: "auto",
    });
    assert.equal(noPkgKnip.ok, true);
    assert.equal(noPkgKnip.skipped, true);

    const unchangedRuff = runStaticAnalysisCheck({
      tool: "ruff",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
    });
    assert.equal(unchangedRuff.ok, true);

    fs.writeFileSync(
      path.join(dir, "plugins", "demo", "app.mjs"),
      "export function bad(x) { if (x == x) return x; debugger; }\n",
      "utf8",
    );
    const biomeRegressed = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      includePlugins: true,
    });
    assert.equal(biomeRegressed.ok, false);
    assert.ok(biomeRegressed.blockingFindings.length >= 1);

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

    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "fixture", type: "module" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "knip.json"),
      JSON.stringify({
        entry: ["plugins/demo/app.mjs"],
        project: ["**/*.mjs"],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "plugins", "demo", "orphan.mjs"),
      "export const dead = 1;\n",
      "utf8",
    );
    execFileSync(
      "git",
      ["add", "package.json", "knip.json", "plugins/demo/orphan.mjs"],
      {
        cwd: dir,
        env: gitEnv,
      },
    );
    const knipRegressed = runStaticAnalysisCheck({
      tool: "knip",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
    });
    assert.equal(knipRegressed.ok, false);
    assert.ok(
      knipRegressed.blockingFindings.some((f) => f.file.endsWith("orphan.mjs")),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
