import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildToolchainPlan,
  hashFilesDigest,
  resolveCacheEventPolicy,
} from "./plan.mjs";

const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_SH = path.join(ACTION_DIR, "install.sh");

describe("setup-ci-toolchains", () => {
  test("computes deterministic cache keys and skip flags from options-json", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "setup-tc-"));
    try {
      writeFileSync(path.join(tmpDir, ".node-version"), "24.0.0\n");
      writeFileSync(
        path.join(tmpDir, "package-lock.json"),
        '{"lockfileVersion":3}\n',
      );
      writeFileSync(path.join(tmpDir, ".python-version"), "3.13\n");
      writeFileSync(path.join(tmpDir, "requirements.txt"), "pytest==8.0.0\n");

      const plan = buildToolchainPlan({
        nodeVersionFile: ".node-version",
        pythonVersionFile: ".python-version",
        toolchainsRaw: "node,playwright",
        optionsJson: JSON.stringify({
          "npm-lock-files": ["package-lock.json"],
          "pip-requirements": ["requirements.txt"],
          "playwright-lock-files": ["package-lock.json"],
          "playwright-installer": "node",
        }),
        runnerOs: "Linux",
        runnerArch: "X64",
        cwd: tmpDir,
      });

      assert.equal(plan["setup-python"], "true");
      assert.equal(plan["skip-npm-cache"], "false");
      assert.equal(plan["skip-pip-cache"], "false");
      assert.equal(plan["skip-playwright-cache"], "false");
      assert.match(plan["npm-cache-key"], /^npm-Linux-X64-[0-9a-f]{16}$/u);
      assert.equal(plan["npm-restore-prefix"], "npm-Linux-X64-");
      assert.match(plan["pip-cache-key"], /^pip-Linux-X64-[0-9a-f]{16}$/u);
      assert.match(
        plan["playwright-cache-key"],
        /^playwright-chromium-Linux-X64-[0-9a-f]{16}$/u,
      );
      assert.equal(plan["resolved-toolchains"], "node,python,playwright");

      const digestBefore = hashFilesDigest(["package-lock.json"], tmpDir);
      writeFileSync(
        path.join(tmpDir, "package-lock.json"),
        '{"lockfileVersion":4}\n',
      );
      const digestAfter = hashFilesDigest(["package-lock.json"], tmpDir);
      assert.notEqual(digestBefore, digestAfter);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rejects unknown options-json keys and invalid playwright browser", () => {
    assert.throws(
      () => buildToolchainPlan({ optionsJson: '{"bogus":true}' }),
      /unsupported options-json key/u,
    );
    assert.throws(
      () =>
        buildToolchainPlan({
          optionsJson: '{"playwright-browser":"../evil"}',
        }),
      /invalid playwright-browser/u,
    );
  });

  test("install.sh refreshes stale Playwright binaries on prefix restore-key hit and skips on exact hit", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "setup-tc-inst-"));
    try {
      const binDir = path.join(tmpDir, "bin");
      mkdirSync(binDir);
      const callsLog = path.join(tmpDir, "calls.log");
      const nodeShim = path.join(binDir, "node");
      writeFileSync(
        nodeShim,
        `#!/usr/bin/env bash
printf 'node %s\\n' "$*" >> "${callsLog}"
`,
      );
      chmodSync(nodeShim, 0o755);

      const installPlan = JSON.stringify({
        npmCiDirs: [],
        pipRequirements: [],
        pipRequireHashes: true,
        pipOnlyBinary: true,
        playwrightEnabled: true,
        playwrightBrowser: "chromium",
        playwrightOnlyShell: true,
        playwrightInstaller: "node",
        addLocalBin: false,
      });

      const ghOutPrefix = path.join(tmpDir, "out-prefix");
      const prefixRun = spawnSync("bash", [INSTALL_SH], {
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          HOME: tmpDir,
          INSTALL_PLAN_JSON: installPlan,
          PLAYWRIGHT_CACHE_HIT: "false",
          PLAYWRIGHT_MATCHED_KEY: "playwright-chromium-Linux-X64-oldhash",
          GITHUB_OUTPUT: ghOutPrefix,
        },
      });
      assert.equal(prefixRun.status, 0, prefixRun.stderr);
      assert.match(prefixRun.stdout, /partial prefix hit/u);
      assert.match(
        readFileSync(callsLog, "utf8"),
        /node node_modules\/playwright\/cli\.js install --only-shell chromium/u,
      );
      const prefixOutputs = readFileSync(ghOutPrefix, "utf8");
      assert.match(prefixOutputs, /playwright-downloaded=true/u);
      assert.match(prefixOutputs, /skip-playwright-save=false/u);

      writeFileSync(callsLog, "");
      const ghOutExact = path.join(tmpDir, "out-exact");
      const exactRun = spawnSync("bash", [INSTALL_SH], {
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          HOME: tmpDir,
          INSTALL_PLAN_JSON: installPlan,
          PLAYWRIGHT_CACHE_HIT: "true",
          PLAYWRIGHT_MATCHED_KEY: "playwright-chromium-Linux-X64-newhash",
          GITHUB_OUTPUT: ghOutExact,
        },
      });
      assert.equal(exactRun.status, 0, exactRun.stderr);
      assert.equal(readFileSync(callsLog, "utf8"), "");
      const exactOutputs = readFileSync(ghOutExact, "utf8");
      assert.match(exactOutputs, /playwright-downloaded=false/u);
      assert.match(exactOutputs, /skip-playwright-save=true/u);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("install.sh preserves explicit false for pipOnlyBinary, pipRequireHashes, playwrightOnlyShell, and addLocalBin", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "setup-tc-false-"));
    try {
      const binDir = path.join(tmpDir, "bin");
      mkdirSync(binDir);
      const callsLog = path.join(tmpDir, "calls.log");
      for (const tool of ["python", "node"]) {
        const shim = path.join(binDir, tool);
        writeFileSync(
          shim,
          `#!/usr/bin/env bash
printf '%s %s\\n' "${tool}" "$*" >> "${callsLog}"
`,
        );
        chmodSync(shim, 0o755);
      }

      const ghOut = path.join(tmpDir, "out");
      const ghPath = path.join(tmpDir, "gh-path");
      writeFileSync(ghPath, "");

      const installPlan = JSON.stringify({
        npmCiDirs: [],
        pipRequirements: ["requirements.txt"],
        pipRequireHashes: false,
        pipOnlyBinary: false,
        playwrightEnabled: true,
        playwrightBrowser: "chromium",
        playwrightOnlyShell: false,
        playwrightInstaller: "node",
        addLocalBin: false,
      });

      const run = spawnSync("bash", [INSTALL_SH], {
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          HOME: tmpDir,
          INSTALL_PLAN_JSON: installPlan,
          PLAYWRIGHT_CACHE_HIT: "false",
          GITHUB_OUTPUT: ghOut,
          GITHUB_PATH: ghPath,
        },
      });
      assert.equal(run.status, 0, run.stderr);
      const calls = readFileSync(callsLog, "utf8");
      assert.match(
        calls,
        /^python -m pip install --user --requirement requirements\.txt$/mu,
      );
      assert.doesNotMatch(
        calls,
        /--only-binary|--require-hashes|--only-shell/u,
      );
      assert.match(
        calls,
        /^node node_modules\/playwright\/cli\.js install chromium$/mu,
      );
      assert.equal(readFileSync(ghPath, "utf8"), "");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("resolves cache restore/save policy across events and default-branch refs", () => {
    assert.deepEqual(
      resolveCacheEventPolicy({
        eventName: "pull_request",
        githubRef: "refs/pull/7/merge",
        defaultBranch: "main",
      }),
      { allowRestore: true, allowSave: false },
    );
    assert.deepEqual(
      resolveCacheEventPolicy({
        eventName: "pull_request_target",
        githubRef: "refs/heads/main",
        defaultBranch: "main",
      }),
      { allowRestore: false, allowSave: false },
    );
    assert.deepEqual(
      resolveCacheEventPolicy({
        eventName: "merge_group",
        githubRef: "refs/heads/gh-readonly-queue/main/pr-7",
        defaultBranch: "main",
      }),
      { allowRestore: true, allowSave: false },
    );
    assert.deepEqual(
      resolveCacheEventPolicy({
        eventName: "schedule",
        githubRef: "refs/heads/main",
        defaultBranch: "",
      }),
      { allowRestore: true, allowSave: true },
    );
    assert.deepEqual(
      resolveCacheEventPolicy({
        eventName: "push",
        githubRef: "refs/heads/main",
        defaultBranch: "main",
      }),
      { allowRestore: true, allowSave: true },
    );
    assert.deepEqual(
      resolveCacheEventPolicy({
        eventName: "push",
        githubRef: "refs/heads/feature",
        defaultBranch: "main",
      }),
      { allowRestore: false, allowSave: false },
    );
    assert.deepEqual(
      resolveCacheEventPolicy({
        eventName: "workflow_dispatch",
        githubRef: "refs/heads/main",
        defaultBranch: "main",
      }),
      { allowRestore: true, allowSave: true },
    );
  });
});
