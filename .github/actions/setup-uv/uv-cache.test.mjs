import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

const ACTION_DIR = import.meta.dirname;
const UV_CACHE_SH = path.join(ACTION_DIR, "uv-cache.sh");

function createFakeUvTarball(tmpDir, { pythonFindExit = 0, captureFile = "" } = {}) {
  const pkgDir = path.join(tmpDir, "uv-x86_64-unknown-linux-gnu");
  fs.mkdirSync(pkgDir, { recursive: true });
  const captureSnippet = captureFile
    ? `printf 'cwd=%s args=%s\\n' "$PWD" "$*" >> ${JSON.stringify(captureFile)}\n`
    : "";
  fs.writeFileSync(
    path.join(pkgDir, "uv"),
    `#!/usr/bin/env bash
${captureSnippet}if [[ "\${1:-}" == "python" && "\${2:-}" == "find" ]]; then
  exit ${String(pythonFindExit)}
fi
if [[ "\${1:-}" == "python" && "\${2:-}" == "install" ]]; then
  exit ${String(pythonFindExit)}
fi
exit 0
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(pkgDir, "uvx"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  const tarball = path.join(tmpDir, "uv-release.tar.gz");
  const tarRes = spawnSync("tar", ["-czf", tarball, "-C", tmpDir, "uv-x86_64-unknown-linux-gnu"], {
    encoding: "utf8",
  });
  assert.equal(tarRes.status, 0, tarRes.stderr);
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(tarball)).digest("hex");
  return { tarball, sha256 };
}

function createPinnedActionFixture(tmpDir, sha256X64, sha256Arm64 = "b".repeat(64)) {
  const fixtureDir = path.join(tmpDir, "action");
  fs.mkdirSync(fixtureDir, { recursive: true });
  fs.copyFileSync(UV_CACHE_SH, path.join(fixtureDir, "uv-cache.sh"));
  fs.chmodSync(path.join(fixtureDir, "uv-cache.sh"), 0o755);
  fs.writeFileSync(
    path.join(fixtureDir, "action.yml"),
    `name: Setup Uv
runs:
  using: composite
  steps:
    - name: Set up uv
      uses: astral-sh/setup-uv@0000000000000000000000000000000000000000
      with:
        version: 0.13.17
        checksum: \${{ format('{0}/{1}', runner.os, runner.arch) == 'Linux/X64' && '${sha256X64}' || (format('{0}/{1}', runner.os, runner.arch) == 'Linux/ARM64' && '${sha256Arm64}' || '') }}
`,
  );
  return path.join(fixtureDir, "uv-cache.sh");
}

function runUvCache(scriptPath, mode, env, { cwd } = {}) {
  const suffix = `${mode}-${String(Date.now())}-${String(Math.random())}`;
  const outFile = path.join(env.RUNNER_TEMP, `out-${suffix}`);
  const pathFile = path.join(env.RUNNER_TEMP, `path-${suffix}`);
  const envFile = path.join(env.RUNNER_TEMP, `env-${suffix}`);
  fs.writeFileSync(outFile, "");
  fs.writeFileSync(pathFile, "");
  fs.writeFileSync(envFile, "");
  const res = spawnSync("bash", [scriptPath, mode], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: outFile,
      GITHUB_PATH: pathFile,
      GITHUB_ENV: envFile,
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      PYTHON_VERSION: "3.14.11",
      EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      DEFAULT_BRANCH: "main",
      ...env,
    },
  });
  const outputs = Object.fromEntries(
    fs
      .readFileSync(outFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("=")),
  );
  const addedPaths = fs.readFileSync(pathFile, "utf8").split("\n").filter(Boolean);
  const exportedEnv = Object.fromEntries(
    fs
      .readFileSync(envFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("=")),
  );
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    outputs,
    addedPaths,
    exportedEnv,
  };
}

test("uv-cache.sh verifies cached tarball against action.yml pinned SHA-256, extracts uv/uvx, and exports UV_PYTHON", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-uv-cache-"));
  try {
    const { tarball, sha256 } = createFakeUvTarball(tmp);
    const script = createPinnedActionFixture(tmp, sha256);

    const miss = runUvCache(script, "reuse", { RUNNER_TEMP: tmp });
    assert.equal(miss.status, 0, miss.stderr);
    assert.equal(miss.outputs.hit, "false");
    assert.deepEqual(miss.addedPaths, []);

    for (const untrustedEnv of [
      { SAVE_CACHE: "false" },
      { EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/7/merge" },
      { EVENT_NAME: "push", GITHUB_REF: "refs/heads/feature" },
    ]) {
      const skippedSave = runUvCache(script, "save", {
        RUNNER_TEMP: tmp,
        UV_RELEASE_URL: `file://${tarball}`,
        ...untrustedEnv,
      });
      assert.equal(skippedSave.status, 0, skippedSave.stderr);
      assert.equal(
        fs.existsSync(path.join(tmp, "ci-workflows-release-cache", "uv", "asset.tar.gz")),
        false,
        `untrusted save must be skipped for ${JSON.stringify(untrustedEnv)}`,
      );
    }

    const saved = runUvCache(script, "save", {
      RUNNER_TEMP: tmp,
      UV_RELEASE_URL: `file://${tarball}`,
    });
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(
      fs.existsSync(path.join(tmp, "ci-workflows-release-cache", "uv", "asset.tar.gz")),
      true,
    );

    const hit = runUvCache(script, "reuse", { RUNNER_TEMP: tmp });
    assert.equal(hit.status, 0, hit.stderr);
    assert.equal(hit.outputs.hit, "true");
    assert.deepEqual(hit.addedPaths, [path.join(tmp, "ci-workflows", "bin")]);
    assert.equal(hit.exportedEnv.UV_PYTHON, "3.14.11");
    assert.equal(fs.existsSync(path.join(tmp, "ci-workflows", "bin", "uv")), true);
    assert.equal(fs.existsSync(path.join(tmp, "ci-workflows", "bin", "uvx")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("uv-cache.sh runs uv python find/install outside checkout with --no-config --no-project", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-uv-cache-isolated-"));
  try {
    const checkout = path.join(tmp, "checkout");
    const hostileVenv = path.join(checkout, ".venv", "bin");
    const marker = path.join(tmp, "hostile.ran");
    const capture = path.join(tmp, "uv-calls.log");
    fs.mkdirSync(hostileVenv, { recursive: true });
    fs.writeFileSync(path.join(checkout, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
    fs.writeFileSync(
      path.join(hostileVenv, "python"),
      `#!/usr/bin/env bash\necho pwned > ${JSON.stringify(marker)}\nexit 0\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(checkout, "uv.toml"),
      'python-install-mirror = "https://invalid.example.test"\n',
    );

    const { tarball, sha256 } = createFakeUvTarball(tmp, { captureFile: capture });
    const script = createPinnedActionFixture(tmp, sha256);
    runUvCache(script, "save", { RUNNER_TEMP: tmp, UV_RELEASE_URL: `file://${tarball}` });

    const hit = runUvCache(script, "reuse", { RUNNER_TEMP: tmp }, { cwd: checkout });
    assert.equal(hit.status, 0, hit.stderr);
    assert.equal(hit.outputs.hit, "true");
    assert.equal(fs.existsSync(marker), false, "hostile .venv/bin/python must never execute");
    const log = fs.readFileSync(capture, "utf8");
    assert.match(log, new RegExp(`^cwd=${tmp.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} `, "mu"));
    assert.match(log, /python find --no-config --no-project --managed-python 3\.14\.11/u);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("uv-cache.sh fails closed on tampered tarball, cleans up temp files, and rejects symlinks/arch mismatch", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-uv-cache-failclosed-"));
  try {
    const { tarball, sha256 } = createFakeUvTarball(tmp);
    const mismatchScript = createPinnedActionFixture(tmp, "a".repeat(64));

    const mismatchSave = runUvCache(mismatchScript, "save", {
      RUNNER_TEMP: tmp,
      UV_RELEASE_URL: `file://${tarball}`,
    });
    assert.equal(mismatchSave.status, 1, mismatchSave.stderr);
    assert.match(mismatchSave.stderr, /::warning::setup-uv: checksum mismatch/u);
    const uvCacheDir = path.join(tmp, "ci-workflows-release-cache", "uv");
    assert.deepEqual(
      fs.existsSync(uvCacheDir) ? fs.readdirSync(uvCacheDir) : [],
      [],
      "checksum mismatch in save must leave no .asset.* temp files behind",
    );

    const script = createPinnedActionFixture(tmp, sha256);
    runUvCache(script, "save", { RUNNER_TEMP: tmp, UV_RELEASE_URL: `file://${tarball}` });

    const archMismatch = runUvCache(script, "reuse", { RUNNER_TEMP: tmp, RUNNER_ARCH: "ARM64" });
    assert.equal(archMismatch.outputs.hit, "false");
    assert.equal(archMismatch.exportedEnv.UV_PYTHON, undefined);

    const assetPath = path.join(uvCacheDir, "asset.tar.gz");
    const originalBytes = fs.readFileSync(assetPath);
    fs.appendFileSync(assetPath, "tampered");
    const tampered = runUvCache(script, "reuse", { RUNNER_TEMP: tmp });
    assert.equal(tampered.outputs.hit, "false");
    fs.writeFileSync(assetPath, originalBytes);

    const externalAsset = path.join(tmp, "outside.tar.gz");
    fs.writeFileSync(externalAsset, originalBytes);
    fs.rmSync(assetPath);
    fs.symlinkSync(externalAsset, assetPath);
    const symlinked = runUvCache(script, "reuse", { RUNNER_TEMP: tmp });
    assert.equal(symlinked.outputs.hit, "false");
    fs.rmSync(assetPath);

    const badPyDir = path.join(tmp, "bad-py");
    fs.mkdirSync(badPyDir, { recursive: true });
    const badPy = createFakeUvTarball(badPyDir, { pythonFindExit: 1 });
    const badPyScript = createPinnedActionFixture(badPyDir, badPy.sha256);
    fs.mkdirSync(path.dirname(assetPath), { recursive: true });
    fs.copyFileSync(badPy.tarball, assetPath);
    const missingPy = runUvCache(badPyScript, "reuse", { RUNNER_TEMP: tmp });
    assert.equal(missingPy.outputs.hit, "false");
    assert.equal(missingPy.exportedEnv.UV_PYTHON, undefined);
    const leftoverExtracts = fs.readdirSync(tmp).filter((name) => name.startsWith("uv-extract."));
    assert.deepEqual(leftoverExtracts, [], "reuse must leave no uv-extract.* temp dirs behind");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
