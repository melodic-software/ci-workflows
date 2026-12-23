/**
 * Trusted npm CLI provisioning and fail-closed process/JSON validation helpers
 * for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Check whether an executable exists on `PATH` using `env`.
 * @param {string} name
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function hasCommand(name, env = process.env) {
  const res = spawnSync(
    "bash",
    ["-c", 'command -v "$1" >/dev/null 2>&1', "_", name],
    {
      stdio: "ignore",
      env,
    },
  );
  return res.status === 0;
}

const PROVISION_LOCK_TIMEOUT_MS = 120_000;
const PROVISION_LOCK_POLL_MS = 50;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function resolveToolsCacheRoot(env) {
  return (
    env.AUTOMATION_SA_TOOLS_CACHE_DIR ||
    path.join(
      env.RUNNER_TEMP || os.tmpdir(),
      "ci-workflows-release-cache",
      "npm-tools",
    )
  );
}

function removeIfStaleLock(lockDir) {
  try {
    const stat = fs.statSync(lockDir);
    if (Date.now() - stat.mtimeMs > PROVISION_LOCK_TIMEOUT_MS) {
      fs.rmSync(lockDir, { recursive: true, force: true });
      return true;
    }
    return false;
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === "ENOENT") return true;
    throw error;
  }
}

function acquireProvisionLock(lockDir) {
  const deadline = Date.now() + PROVISION_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      return;
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code !== "EEXIST") throw error;
    }
    if (removeIfStaleLock(lockDir)) continue;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for provisioning lock: ${lockDir}`);
    }
    sleepMs(PROVISION_LOCK_POLL_MS);
  }
}

function withProvisionLock(lockDir, fn) {
  acquireProvisionLock(lockDir);
  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

/**
 * Copy `env` for an npm run that reads no user or global config and runs no lifecycle scripts.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} emptyNpmrc
 */
export function buildIsolatedNpmEnv(env, emptyNpmrc) {
  /** @type {NodeJS.ProcessEnv} */
  const installEnv = { ...env };
  delete installEnv.NPM_CONFIG_GLOBALCONFIG;
  delete installEnv.npm_config_globalconfig;
  installEnv.NPM_CONFIG_USERCONFIG = emptyNpmrc;
  installEnv.npm_config_userconfig = emptyNpmrc;
  installEnv.NPM_CONFIG_IGNORE_SCRIPTS = "true";
  installEnv.npm_config_ignore_scripts = "true";
  return installEnv;
}

function isCacheReady(baseCache, binPath) {
  return (
    fs.existsSync(binPath) &&
    fs.existsSync(path.join(baseCache, ".provisioned"))
  );
}

function stageAndInstallPackage(toolsCacheRoot, binName, pkgSpec, env) {
  const stagingDir = fs.mkdtempSync(path.join(toolsCacheRoot, ".staging-"));
  const emptyNpmrc = path.join(stagingDir, "empty.npmrc");
  fs.writeFileSync(emptyNpmrc, "", { encoding: "utf8", mode: 0o600 });
  const installRes = spawnSync(
    "npm",
    [
      "install",
      "--prefix",
      stagingDir,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-save",
      pkgSpec,
    ],
    {
      cwd: stagingDir,
      env: buildIsolatedNpmEnv(env, emptyNpmrc),
      encoding: "utf8",
    },
  );
  const stagedBinPath = path.join(stagingDir, "node_modules", ".bin", binName);
  if (
    installRes.error ||
    installRes.status !== 0 ||
    !fs.existsSync(stagedBinPath)
  ) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw new Error(
      `Failed to provision trusted ${pkgSpec}: ${installRes.error?.message || (installRes.stderr || "").trim() || `exit ${String(installRes.status)}`}`,
    );
  }
  fs.writeFileSync(path.join(stagingDir, ".provisioned"), "ok\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  return stagingDir;
}

/**
 * Resolve a trusted npm CLI binary strictly outside the PR checkout (never executes `<rootDir>/node_modules/.bin/*`
 * and never reads PR-controlled `.npmrc`). Synchronized across processes via directory lock + atomic staging.
 * @param {string} binName
 * @param {string} pkgSpec
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {readonly string[]}
 */
export function resolveTrustedNpmBinary(binName, pkgSpec, env = process.env) {
  if (hasCommand(binName, env)) return [binName];
  const toolsCacheRoot = resolveToolsCacheRoot(env);
  const cacheSlug = `${binName}-${pkgSpec.replace(/[^a-zA-Z0-9._-]/gu, "_")}`;
  const baseCache = path.join(toolsCacheRoot, cacheSlug);
  const binPath = path.join(baseCache, "node_modules", ".bin", binName);
  if (isCacheReady(baseCache, binPath)) return [binPath];

  fs.mkdirSync(toolsCacheRoot, { recursive: true, mode: 0o700 });
  return withProvisionLock(
    path.join(toolsCacheRoot, `${cacheSlug}.lock`),
    () => {
      if (isCacheReady(baseCache, binPath)) return [binPath];
      fs.rmSync(baseCache, { recursive: true, force: true });
      const stagingDir = stageAndInstallPackage(
        toolsCacheRoot,
        binName,
        pkgSpec,
        env,
      );
      try {
        fs.renameSync(stagingDir, baseCache);
      } catch (error) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        throw error;
      }
      return [binPath];
    },
  );
}

const DETAIL_END_LENGTH = 300;

function outputDetail(res) {
  const text = (res.stderr || res.stdout || "").trim();
  const detail =
    text.length > 2 * DETAIL_END_LENGTH
      ? `${text.slice(0, DETAIL_END_LENGTH)} ... ${text.slice(-DETAIL_END_LENGTH)}`
      : text;
  return detail ? `: ${detail}` : "";
}

/**
 * Validate scanner process completion and fail closed on spawn errors, signals, or unexpected exit codes.
 * @param {string} tool
 * @param {import("node:child_process").SpawnSyncReturns<string>} res
 * @param {readonly number[]} allowedExitCodes
 */
export function assertProcessSucceeded(tool, res, allowedExitCodes) {
  if (res.error) {
    throw new Error(`${tool} failed to execute: ${res.error.message}`);
  }
  if (res.signal) {
    throw new Error(`${tool} terminated by signal ${res.signal}`);
  }
  if (res.status === null || !allowedExitCodes.includes(res.status)) {
    throw new Error(
      `${tool} exited unexpectedly with status ${String(res.status)}${outputDetail(res)}`,
    );
  }
}

/**
 * Parse required JSON payload from scanner output, failing closed on empty or malformed JSON.
 * @param {string} tool
 * @param {string} text
 * @param {"object" | "array"} expectedKind
 */
export function assertValidJsonPayload(
  tool,
  text,
  expectedKind,
  stderrText = "",
) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    const errDetail = String(stderrText || "")
      .trim()
      .slice(0, 300);
    throw new Error(
      `${tool} produced empty output instead of valid JSON${errDetail ? `: ${errDetail}` : ""}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const startIdx = trimmed.search(/[{[]/u);
    if (startIdx > 0) {
      try {
        parsed = JSON.parse(trimmed.slice(startIdx));
      } catch {
        throw new Error(`${tool} produced malformed JSON output`);
      }
    } else {
      throw new Error(`${tool} produced malformed JSON output`);
    }
  }
  const okKind =
    expectedKind === "array"
      ? Array.isArray(parsed)
      : parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  if (!okKind) {
    throw new Error(`${tool} produced unexpected JSON root type`);
  }
}

export function runScanner({
  tool,
  command,
  cwd,
  env,
  findingsExitCodes,
  noFindingsExitCodes = [0],
  parse,
}) {
  const [binary, ...args] = command;
  const res = spawnSync(binary, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded(tool, res, [
    ...noFindingsExitCodes,
    ...findingsExitCodes,
  ]);
  const findings = parse(res);
  if (!noFindingsExitCodes.includes(res.status) && findings.length === 0) {
    throw new Error(
      `${tool} exited ${String(res.status)} without parseable findings${outputDetail(res)}`,
    );
  }
  return findings;
}
