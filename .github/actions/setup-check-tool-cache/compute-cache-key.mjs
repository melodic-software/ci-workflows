#!/usr/bin/env node
/**
 * Deterministically compute the shared tool-cache key for `factory-checks.yml`
 * from runner OS, architecture, and every pinned tool version/SHA-256 manifest.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CACHE_SCHEMA_VERSION = "v1";

/**
 * Walk upward from `startDir` until `.github/osv-scanner-pin.json` is found.
 * @param {string} startDir
 * @returns {string}
 */
export function resolveRepoRoot(
  startDir = path.dirname(fileURLToPath(import.meta.url)),
) {
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, ".github", "osv-scanner-pin.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(
        `Unable to locate repository root containing .github/osv-scanner-pin.json from ${startDir}`,
      );
    }
    dir = parent;
  }
}

/**
 * Extract a composite action input default from `action.yml`.
 * @param {string} filePath
 * @param {string} inputName
 * @returns {string}
 */
function readActionInputDefault(filePath, inputName) {
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/u);
  const start = lines.indexOf(`  ${inputName}:`);
  if (start === -1) {
    throw new Error(`Missing input '${inputName}' in ${filePath}`);
  }
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}\S/u.test(lines[i])) break;
    const match = lines[i].match(/^ {4}default:\s*['"]?([^'"#]+?)['"]?\s*$/u);
    if (match) return match[1].trim();
  }
  throw new Error(`Missing default for input '${inputName}' in ${filePath}`);
}

/**
 * Extract a pinned constant `const <CONST_NAME> = "<value>"` from a JS/MJS file.
 * @param {string} filePath
 * @param {string} constName
 * @returns {string}
 */
function readPinnedJsConstant(filePath, constName) {
  const source = fs.readFileSync(filePath, "utf8");
  const match = new RegExp(
    `\\bconst\\s+${constName}\\s*=\\s*["']([^"']+)["']`,
    "u",
  ).exec(source);
  if (!match) {
    throw new Error(`Missing pinned constant '${constName}' in ${filePath}`);
  }
  return match[1].trim();
}

/**
 * Collect the sorted, deterministic tool pin manifest from `repoRoot`.
 * @param {string} [repoRoot]
 * @returns {Record<string, string>}
 */
export function collectToolPinManifest(repoRoot = resolveRepoRoot()) {
  const actionsDir = path.join(repoRoot, ".github", "actions");
  const osvPinPath = path.join(repoRoot, ".github", "osv-scanner-pin.json");
  const osvPin = JSON.parse(fs.readFileSync(osvPinPath, "utf8"));

  /** @type {Record<string, string>} */
  const raw = {
    "actionlint.version": readActionInputDefault(
      path.join(actionsDir, "actionlint", "action.yml"),
      "version",
    ),
    "actionlint.sha256": readActionInputDefault(
      path.join(actionsDir, "actionlint", "action.yml"),
      "sha256",
    ),
    "actionlint.shellcheck-version": readActionInputDefault(
      path.join(actionsDir, "actionlint", "action.yml"),
      "shellcheck-version",
    ),
    "actionlint.shellcheck-sha256": readActionInputDefault(
      path.join(actionsDir, "actionlint", "action.yml"),
      "shellcheck-sha256",
    ),
    "biome.version": readPinnedJsConstant(
      path.join(actionsDir, "check-static-analysis", "tools", "biome.mjs"),
      "PINNED_BIOME_VERSION",
    ),
    "check-comment-lint.python-version": readActionInputDefault(
      path.join(actionsDir, "check-comment-lint", "action.yml"),
      "python-version",
    ),
    "check-jsonschema.version": readActionInputDefault(
      path.join(actionsDir, "check-jsonschema", "action.yml"),
      "version",
    ),
    "check-jsonschema.python-version": readActionInputDefault(
      path.join(actionsDir, "check-jsonschema", "action.yml"),
      "python-version",
    ),
    "editorconfig-checker.version": readActionInputDefault(
      path.join(actionsDir, "editorconfig-checker", "action.yml"),
      "version",
    ),
    "editorconfig-checker.sha256": readActionInputDefault(
      path.join(actionsDir, "editorconfig-checker", "action.yml"),
      "sha256",
    ),
    "gitleaks.version": readActionInputDefault(
      path.join(actionsDir, "gitleaks", "action.yml"),
      "version",
    ),
    "gitleaks.sha256": readActionInputDefault(
      path.join(actionsDir, "gitleaks", "action.yml"),
      "sha256",
    ),
    "knip.version": readPinnedJsConstant(
      path.join(actionsDir, "check-static-analysis", "tools", "knip.mjs"),
      "PINNED_KNIP_VERSION",
    ),
    "lychee-offline.version": readActionInputDefault(
      path.join(actionsDir, "lychee-offline", "action.yml"),
      "version",
    ),
    "lychee-offline.sha256": readActionInputDefault(
      path.join(actionsDir, "lychee-offline", "action.yml"),
      "sha256",
    ),
    "markdownlint.version": readActionInputDefault(
      path.join(actionsDir, "markdownlint", "action.yml"),
      "version",
    ),
    "markdownlint.node-version": readActionInputDefault(
      path.join(actionsDir, "markdownlint", "action.yml"),
      "node-version",
    ),
    "osv-scanner.version": String(osvPin.version ?? ""),
    "osv-scanner.binary.sha256": String(osvPin.binary?.sha256 ?? ""),
    "osv-scanner.provenance.sha256": String(osvPin.provenance?.sha256 ?? ""),
    "osv-scanner.verifier.version": String(osvPin.verifier?.version ?? ""),
    "osv-scanner.verifier.sha256": String(osvPin.verifier?.sha256 ?? ""),
    "ruff.version": readPinnedJsConstant(
      path.join(actionsDir, "check-static-analysis", "tools", "ruff.mjs"),
      "PINNED_RUFF_VERSION",
    ),
    "shellcheck.version": readActionInputDefault(
      path.join(actionsDir, "shellcheck", "action.yml"),
      "version",
    ),
    "shellcheck.sha256": readActionInputDefault(
      path.join(actionsDir, "shellcheck", "action.yml"),
      "sha256",
    ),
    "typos.version": readActionInputDefault(
      path.join(actionsDir, "typos", "action.yml"),
      "version",
    ),
    "typos.sha256": readActionInputDefault(
      path.join(actionsDir, "typos", "action.yml"),
      "sha256",
    ),
    "vulture.version": readPinnedJsConstant(
      path.join(actionsDir, "check-static-analysis", "tools", "vulture.mjs"),
      "PINNED_VULTURE_VERSION",
    ),
  };

  /** @type {Record<string, string>} */
  const sorted = {};
  for (const key of Object.keys(raw).sort()) {
    const val = raw[key];
    if (!val) {
      throw new Error(`Empty tool pin value for '${key}'`);
    }
    sorted[key] = val;
  }
  return sorted;
}

/**
 * Compute deterministic `factory-checks` tool cache key and restore prefix.
 * @param {{ readonly repoRoot?: string; readonly runnerOs: string; readonly runnerArch: string }} opts
 */
export function computeToolCacheKey(opts) {
  const runnerOs = String(opts.runnerOs || "").trim();
  const runnerArch = String(opts.runnerArch || "").trim();
  if (!runnerOs || !runnerArch) {
    throw new Error("runnerOs and runnerArch are required");
  }
  const manifest = collectToolPinManifest(opts.repoRoot ?? resolveRepoRoot());
  const manifestHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex");
  const restorePrefix = `factory-checks-tools-${runnerOs}-${runnerArch}-${CACHE_SCHEMA_VERSION}-`;
  const cacheKey = `${restorePrefix}${manifestHash.slice(0, 16)}`;
  return { cacheKey, restorePrefix, manifestHash, manifest };
}

function main() {
  const result = computeToolCacheKey({
    runnerOs: process.env.RUNNER_OS || "",
    runnerArch: process.env.RUNNER_ARCH || "",
  });
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `${[
        `cache-key=${result.cacheKey}`,
        `restore-prefix=${result.restorePrefix}`,
        `manifest-hash=${result.manifestHash}`,
      ].join("\n")}\n`,
      "utf8",
    );
  }
  process.stdout.write(`${result.cacheKey}\n`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
