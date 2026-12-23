#!/usr/bin/env node
/**
 * Deterministically compute the shared tool-cache key for `run-checks.yml`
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
 * Extract a step input value from `action.yml` (e.g. `version:` or `checksum:` under `with:`).
 * @param {string} filePath
 * @param {RegExp} pattern
 * @param {string} label
 * @returns {string}
 */
function readActionRegexField(filePath, pattern, label) {
  const content = fs.readFileSync(filePath, "utf8");
  const match = pattern.exec(content);
  if (!match?.[1]) {
    throw new Error(`Missing ${label} in ${filePath}`);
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
  const nodeVersionPath = path.join(repoRoot, ".node-version");
  const nodeVersion = fs
    .readFileSync(nodeVersionPath, "utf8")
    .trim()
    .replace(/^v/u, "");
  const setupUvPath = path.join(actionsDir, "setup-uv", "action.yml");

  /**
   * @param {string} action
   * @param {readonly string[]} inputs
   * @returns {Record<string, string>}
   */
  const inputPins = (action, inputs) =>
    Object.fromEntries(
      inputs.map((input) => [
        `${action}.${input}`,
        readActionInputDefault(
          path.join(actionsDir, action, "action.yml"),
          input,
        ),
      ]),
    );

  const arm64Digests = Object.fromEntries(
    [
      "actionlint",
      "editorconfig-checker",
      "gitleaks",
      "shellcheck",
      "typos",
      "zizmor",
    ].map((action) => {
      const digests = fs
        .readFileSync(path.join(actionsDir, action, "action.yml"), "utf8")
        .matchAll(/^\s+SHA256_ARM64:\s*([0-9a-f]{64})\s*$/gmu);
      return [
        `${action}.sha256-arm64`,
        [...new Set(Array.from(digests, (match) => match[1]))].join(","),
      ];
    }),
  );

  /** @type {Record<string, string>} */
  const raw = {
    ...arm64Digests,
    ...inputPins("actionlint", [
      "version",
      "sha256",
      "shellcheck-version",
      "shellcheck-sha256",
    ]),
    ...inputPins("check-comment-lint", ["python-version"]),
    ...inputPins("check-jsonschema", ["version", "python-version"]),
    ...inputPins("editorconfig-checker", ["version", "sha256"]),
    ...inputPins("gitleaks", ["version", "sha256"]),
    "node.version": nodeVersion,
    "osv-scanner.version": String(osvPin.version ?? ""),
    "osv-scanner.binary.sha256": String(osvPin.binary?.sha256 ?? ""),
    "osv-scanner.binary-arm64.sha256": String(osvPin.binaryArm64?.sha256 ?? ""),
    "osv-scanner.provenance.sha256": String(osvPin.provenance?.sha256 ?? ""),
    "osv-scanner.verifier.version": String(osvPin.verifier?.version ?? ""),
    "osv-scanner.verifier.sha256": String(osvPin.verifier?.sha256 ?? ""),
    "osv-scanner.verifier-arm64.sha256": String(
      osvPin.verifierArm64?.sha256 ?? "",
    ),
    "setup-uv.version": readActionRegexField(
      setupUvPath,
      /^\s+version:\s*([0-9]+\.[0-9]+\.[0-9]+)\s*$/mu,
      "setup-uv version",
    ),
    "setup-uv.checksum": readActionRegexField(
      setupUvPath,
      /([0-9a-f]{64})/u,
      "setup-uv checksum",
    ),
    "setup-uv.checksum-arm64": readActionRegexField(
      setupUvPath,
      /'Linux\/ARM64' && '([0-9a-f]{64})'/u,
      "setup-uv ARM64 checksum",
    ),
    ...inputPins("shellcheck", ["version", "sha256"]),
    ...inputPins("typos", ["version", "sha256"]),
    ...inputPins("zizmor", ["version", "sha256"]),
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
 * Compute deterministic `run-checks` tool cache key and restore prefix.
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
  const restorePrefix = `run-checks-tools-${runnerOs}-${runnerArch}-${CACHE_SCHEMA_VERSION}-`;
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
