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

/**
 * Resolve a trusted npm CLI binary strictly outside the PR checkout (never executes `<rootDir>/node_modules/.bin/*`
 * and never reads PR-controlled `.npmrc`).
 * @param {string} binName
 * @param {string} pkgSpec
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {readonly string[]}
 */
export function resolveTrustedNpmBinary(binName, pkgSpec, env = process.env) {
  if (hasCommand(binName, env)) return [binName];
  const toolsCacheRoot =
    env.AUTOMATION_SA_TOOLS_CACHE_DIR ||
    env.FACTORY_SA_TOOLS_CACHE_DIR ||
    path.join(
      env.RUNNER_TEMP || os.tmpdir(),
      "ci-workflows-release-cache",
      "npm-tools",
    );
  const baseCache = path.join(
    toolsCacheRoot,
    `${binName}-${pkgSpec.replace(/[^a-zA-Z0-9._-]/gu, "_")}`,
  );
  const binPath = path.join(baseCache, "node_modules", ".bin", binName);
  if (fs.existsSync(binPath)) return [binPath];
  fs.mkdirSync(baseCache, { recursive: true, mode: 0o700 });
  const emptyNpmrc = path.join(baseCache, "empty.npmrc");
  fs.writeFileSync(emptyNpmrc, "", { encoding: "utf8", mode: 0o600 });
  /** @type {NodeJS.ProcessEnv} */
  const installEnv = { ...env };
  delete installEnv.NPM_CONFIG_GLOBALCONFIG;
  delete installEnv.npm_config_globalconfig;
  installEnv.NPM_CONFIG_USERCONFIG = emptyNpmrc;
  installEnv.npm_config_userconfig = emptyNpmrc;
  installEnv.NPM_CONFIG_IGNORE_SCRIPTS = "true";
  installEnv.npm_config_ignore_scripts = "true";
  const installRes = spawnSync(
    "npm",
    [
      "install",
      "--prefix",
      baseCache,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-save",
      pkgSpec,
    ],
    { cwd: baseCache, env: installEnv, encoding: "utf8" },
  );
  if (installRes.error || installRes.status !== 0 || !fs.existsSync(binPath)) {
    throw new Error(
      `Failed to provision trusted ${pkgSpec}: ${installRes.error?.message || (installRes.stderr || "").trim() || `exit ${String(installRes.status)}`}`,
    );
  }
  return [binPath];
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
    const detail = (res.stderr || res.stdout || "").trim().slice(0, 300);
    throw new Error(
      `${tool} exited unexpectedly with status ${String(res.status)}${detail ? `: ${detail}` : ""}`,
    );
  }
}

/**
 * Parse required JSON payload from scanner output, failing closed on empty or malformed JSON.
 * @param {string} tool
 * @param {string} text
 * @param {"object" | "array"} expectedKind
 */
export function assertValidJsonPayload(tool, text, expectedKind) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    throw new Error(`${tool} produced empty output instead of valid JSON`);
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
