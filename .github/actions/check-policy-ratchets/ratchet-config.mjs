import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  loadConfig,
} from "#automation-core/config";

const CONFIG_PROBE_ORDER = Object.freeze([
  "automation.json",
  ".github/automation.json",
]);

/**
 * Resolve config path honoring explicit input else probing `automation.json`
 * and `.github/automation.json` in the working tree.
 * @param {string} rootDir
 * @param {string | undefined} explicitPath
 * @returns {string}
 */
export function resolvePolicyConfigPath(rootDir, explicitPath) {
  const trimmed = String(explicitPath ?? "").trim();
  if (trimmed) return trimmed;
  for (const candidate of CONFIG_PROBE_ORDER) {
    if (existsSync(path.join(rootDir, candidate))) return candidate;
  }
  return DEFAULT_CONFIG_PATH;
}

/**
 * Qualify a bare branch name as `origin/<branch>`; empty stays empty.
 * @param {string | undefined} baseRef
 * @returns {string}
 */
export function qualifyBaseRef(baseRef) {
  if (!baseRef) return "";
  return baseRef.startsWith("origin/") || baseRef.startsWith("refs/")
    ? baseRef
    : `origin/${baseRef}`;
}

/**
 * @param {string} rootDir
 * @param {readonly string[]} args
 * @returns {string | null}
 */
function gitOutput(rootDir, args) {
  try {
    return execFileSync("git", args, {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {string} filePath
 */
function isBlobAtRef(rootDir, baseRef, filePath) {
  return (
    gitOutput(rootDir, ["cat-file", "-t", `${baseRef}:${filePath}`])?.trim() ===
    "blob"
  );
}

/**
 * @param {string} rootDir
 * @param {string | undefined} explicitPath
 */
function loadWorkingTreeConfig(rootDir, explicitPath) {
  const configPath = resolvePolicyConfigPath(rootDir, explicitPath);
  const fullPath = path.join(rootDir, configPath);
  if (!existsSync(fullPath)) {
    return {
      config: DEFAULT_AUTOMATION_CONFIG,
      source: "working tree (no config file; shipped defaults)",
    };
  }
  return {
    config: loadConfig({
      jsonText: readFileSync(fullPath, "utf8"),
      sourcePath: configPath,
    }),
    source: `working tree:${configPath}`,
  };
}

/**
 * Load ratchet settings from `baseRef` when given, else from the working tree.
 * A base with no config file yields the shipped defaults, which is what that
 * revision is itself evaluated with; an unresolvable base ref or an invalid
 * base config throws.
 * @param {{
 *   readonly rootDir: string;
 *   readonly explicitPath?: string;
 *   readonly baseRef: string;
 * }} params
 */
export function loadRatchetConfig({ rootDir, explicitPath, baseRef }) {
  if (!baseRef) return loadWorkingTreeConfig(rootDir, explicitPath);
  if (
    gitOutput(rootDir, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${baseRef}^{commit}`,
    ]) === null
  ) {
    throw new Error(
      `policy-ratchets: base ref ${baseRef} does not resolve; ratchet settings must come from the base revision.`,
    );
  }
  const trimmed = String(explicitPath ?? "").trim();
  const candidates = trimmed ? [trimmed] : CONFIG_PROBE_ORDER;
  const configPath = candidates.find((candidate) =>
    isBlobAtRef(rootDir, baseRef, candidate),
  );
  if (configPath === undefined) {
    return {
      config: DEFAULT_AUTOMATION_CONFIG,
      source: `${baseRef} (no config file; shipped defaults)`,
    };
  }
  const source = `${baseRef}:${configPath}`;
  const jsonText = gitOutput(rootDir, ["show", source]);
  if (jsonText === null) {
    throw new Error(`policy-ratchets: cannot read ${source}.`);
  }
  return {
    config: loadConfig({ jsonText, sourcePath: source }),
    source,
  };
}
