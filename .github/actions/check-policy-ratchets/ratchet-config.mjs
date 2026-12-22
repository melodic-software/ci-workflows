import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  ConfigValidationError,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  loadConfig,
} from "#automation-core/config";

const CONFIG_PROBE_ORDER = Object.freeze([
  "automation.json",
  ".github/automation.json",
]);
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

/**
 * Normalize an explicit config path to the repository-relative form git lists;
 * a path that is not a repository-relative file path throws.
 * @param {string | undefined} explicitPath
 * @returns {string}
 */
export function normalizeConfigPath(explicitPath) {
  const raw = String(explicitPath ?? "").trim();
  if (!raw) return "";
  const normalized = path.posix.normalize(raw.replaceAll("\\", "/"));
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.endsWith("/") ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error(
      `policy-ratchets: config-path ${raw} must be a repository-relative path to a file.`,
    );
  }
  return normalized;
}

/**
 * Whether a normalized config path names a file other than the default
 * `automation.json`, which probes like an empty path.
 * @param {string} normalized
 * @returns {boolean}
 */
function isExplicit(normalized) {
  return normalized !== "" && normalized !== DEFAULT_CONFIG_PATH;
}

/**
 * List the explicit config path (when given) followed by the default probe
 * order, without duplicates.
 * @param {string} normalized
 * @returns {readonly string[]}
 */
function configCandidates(normalized) {
  return isExplicit(normalized)
    ? [normalized, ...CONFIG_PROBE_ORDER.filter((c) => c !== normalized)]
    : CONFIG_PROBE_ORDER;
}

/**
 * Whether a probed file replaced an absent explicit config path.
 * @param {string} normalized
 * @param {string} configPath
 * @returns {boolean}
 */
function isSubstituted(normalized, configPath) {
  return isExplicit(normalized) && configPath !== normalized;
}

/**
 * Resolve the working-tree config path: the explicit path when present, else
 * `automation.json`, then `.github/automation.json`.
 * @param {string} rootDir
 * @param {string | undefined} explicitPath
 * @returns {string}
 */
export function resolvePolicyConfigPath(rootDir, explicitPath) {
  const normalized = normalizeConfigPath(explicitPath);
  const found = configCandidates(normalized).find((candidate) =>
    existsSync(path.join(rootDir, candidate)),
  );
  return found ?? (normalized || DEFAULT_CONFIG_PATH);
}

/**
 * Map a normalized base branch name to the remote-tracking ref the fetch step
 * writes (`refs/remotes/origin/<branch>`), so a tag or local branch cannot
 * shadow it; empty stays empty.
 * @param {string | undefined} branch
 * @returns {string}
 */
export function qualifyBaseRef(branch) {
  return branch ? `refs/remotes/origin/${branch}` : "";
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
 * Run git and throw, naming `action`, on any non-zero exit.
 * @param {string} rootDir
 * @param {readonly string[]} args
 * @param {string} action
 * @returns {string}
 */
function gitOrThrow(rootDir, args, action) {
  const res = spawnSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(
      `policy-ratchets: cannot ${action} (${String(res.stderr ?? res.error ?? "").trim()}).`,
    );
  }
  return res.stdout;
}

/**
 * Return the blob id of `filePath` at `baseRef`, or `null` when absent. A
 * listing failure or a non-regular-file entry throws.
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {string} filePath
 * @returns {string | null}
 */
function findConfigBlob(rootDir, baseRef, filePath) {
  const listing = gitOrThrow(
    rootDir,
    ["ls-tree", "-z", baseRef, "--", filePath],
    `list ${baseRef}:${filePath}`,
  );
  for (const record of listing.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0 || record.slice(tab + 1) !== filePath) continue;
    const [mode, , oid] = record.slice(0, tab).split(" ");
    if (!REGULAR_FILE_MODES.has(mode ?? "")) {
      throw new Error(
        `policy-ratchets: ${baseRef}:${filePath} has mode ${String(mode)}; the base config must be a regular file.`,
      );
    }
    return oid ?? null;
  }
  return null;
}

/**
 * Validate only `checks.ratchets` and `checks.runChecks.policyRatchetsMode`
 * from the base document so unrelated base sections cannot fail the check.
 * @param {string} jsonText
 * @param {string} source
 */
function loadBaseRatchets(jsonText, source) {
  const parsed = JSON.parse(jsonText);
  const ratchets = parsed?.checks?.ratchets;
  const policyRatchetsMode = parsed?.checks?.runChecks?.policyRatchetsMode;
  const checks = {
    ...(ratchets === undefined ? {} : { ratchets }),
    ...(policyRatchetsMode === undefined
      ? {}
      : { runChecks: { policyRatchetsMode } }),
  };
  return loadConfig({
    raw: {
      schemaVersion: parsed?.schemaVersion,
      ...(Object.keys(checks).length === 0 ? {} : { checks }),
    },
    sourcePath: source,
  });
}

/**
 * The ratchet settings of one config, with `checks.runChecks.policyRatchetsMode`
 * taking precedence over `checks.ratchets.mode`.
 * @param {{ checks?: { ratchets?: object; runChecks?: { policyRatchetsMode?: string } } }} config
 */
export function ratchetsWithMode(config) {
  const ratchets = config.checks?.ratchets ?? {};
  const mode = config.checks?.runChecks?.policyRatchetsMode;
  return mode === undefined ? ratchets : { ...ratchets, mode };
}

/**
 * Identify a finding across the base and head evaluations: the limit in the
 * message differs between them, so it is left out of the key.
 * @param {{ rule: string; file: string; line?: number; column?: number; message: string }} f
 */
function findingKey(f) {
  const message = f.message.replace(
    /\(max \d+\)|> \d+ bytes(?: \(\d+ KB\))?|> \d+ lines/gu,
    "",
  );
  return [f.rule, f.file, f.line ?? "", f.column ?? "", message].join("\0");
}

/**
 * Merge findings from the base and head settings, blocking on either, so a
 * head can tighten its limits but never loosen them.
 * @template {{ rule: string; file: string; line?: number; column?: number; message: string }} F
 * @param {{ readonly blockingFindings: readonly F[]; readonly advisoryFindings: readonly F[] }} baseResult
 * @param {{ readonly blockingFindings: readonly F[]; readonly advisoryFindings: readonly F[] }} headResult
 */
export function strictestResult(baseResult, headResult) {
  const blockingKeys = new Set();
  const blockingFindings = [];
  for (const f of [
    ...baseResult.blockingFindings,
    ...headResult.blockingFindings,
  ]) {
    const key = findingKey(f);
    if (blockingKeys.has(key)) continue;
    blockingKeys.add(key);
    blockingFindings.push(f);
  }
  const advisoryKeys = new Set();
  const advisoryFindings = [];
  for (const f of [
    ...baseResult.advisoryFindings,
    ...headResult.advisoryFindings,
  ]) {
    const key = findingKey(f);
    if (blockingKeys.has(key) || advisoryKeys.has(key)) continue;
    advisoryKeys.add(key);
    advisoryFindings.push(f);
  }
  return Object.freeze({
    ok: blockingFindings.length === 0,
    blockingFindings: Object.freeze(blockingFindings),
    advisoryFindings: Object.freeze(advisoryFindings),
  });
}

/**
 * Combine the base and head evaluations: `ok` and the findings come from
 * `strictestResult`; every other field is the base evaluation's, except the
 * base-only `report` and `summaryMarkdown`, which the caller re-renders.
 * @template {{ rule: string; file: string; line?: number; column?: number; message: string }} F
 * @template {{ readonly ok: boolean; readonly blockingFindings: readonly F[]; readonly advisoryFindings: readonly F[]; readonly report?: unknown; readonly summaryMarkdown?: string }} R
 * @param {R} baseResult
 * @param {R} headResult
 * @returns {Omit<R, "report" | "summaryMarkdown">}
 */
export function mergeEvaluations(baseResult, headResult) {
  const merged = strictestResult(baseResult, headResult);
  const { report: _report, summaryMarkdown: _summary, ...rest } = baseResult;
  return Object.freeze({
    ...rest,
    ok: merged.ok,
    blockingFindings: merged.blockingFindings,
    advisoryFindings: merged.advisoryFindings,
  });
}

/**
 * The shipped defaults, enforced as a floor when a probed file replaces an
 * absent explicit `config-path`.
 */
export const SHIPPED_DEFAULTS = Object.freeze({
  config: DEFAULT_AUTOMATION_CONFIG,
  source: "shipped defaults",
});

/**
 * Load ratchet settings from the working tree.
 * @param {string} rootDir
 * @param {string | undefined} explicitPath
 * @returns {{ config: unknown; source: string; substituted?: boolean }}
 */
export function loadWorkingTreeConfig(rootDir, explicitPath) {
  const configPath = resolvePolicyConfigPath(rootDir, explicitPath);
  const fullPath = path.join(rootDir, configPath);
  const substituted = isSubstituted(
    normalizeConfigPath(explicitPath),
    configPath,
  );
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
    substituted,
  };
}

/**
 * Load ratchet settings from `baseRef` when given, else from the working tree.
 * `substituted` is true when a probed file replaced an absent explicit path.
 * A base with no config file, or with invalid JSON or ratchet settings, yields
 * the shipped defaults (the head settings are enforced as well); invalid input
 * also returns a `warning`. An unresolvable ref, an unreadable blob, or a
 * non-regular-file config throws.
 * @param {{
 *   readonly rootDir: string;
 *   readonly explicitPath?: string;
 *   readonly baseRef: string;
 * }} params
 * @returns {{ config: unknown; source: string; warning?: string; substituted?: boolean }}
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
  const normalized = normalizeConfigPath(explicitPath);
  for (const configPath of configCandidates(normalized)) {
    const oid = findConfigBlob(rootDir, baseRef, configPath);
    if (oid === null) continue;
    const source = `${baseRef}:${configPath}`;
    const jsonText = gitOrThrow(
      rootDir,
      ["cat-file", "blob", oid],
      `read ${source}`,
    );
    const substituted = isSubstituted(normalized, configPath);
    try {
      return {
        config: loadBaseRatchets(jsonText, source),
        source,
        substituted,
      };
    } catch (error) {
      if (
        !(error instanceof SyntaxError) &&
        !(error instanceof ConfigValidationError)
      ) {
        throw error;
      }
      return {
        config: DEFAULT_AUTOMATION_CONFIG,
        source: `${source} (invalid; shipped defaults)`,
        substituted,
        warning: `policy-ratchets: ${source} is invalid (${error.message}); using the shipped defaults plus the head settings.`,
      };
    }
  }
  return {
    config: DEFAULT_AUTOMATION_CONFIG,
    source: `${baseRef} (no config file; shipped defaults)`,
  };
}
