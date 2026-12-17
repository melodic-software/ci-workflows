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
 * Qualify a branch name as `refs/remotes/origin/<branch>` so a tag or local
 * branch named `origin/<branch>` cannot shadow it; empty stays empty.
 * @param {string | undefined} baseRef
 * @returns {string}
 */
export function qualifyBaseRef(baseRef) {
  if (!baseRef) return "";
  if (baseRef.startsWith("refs/")) return baseRef;
  const branch = baseRef.startsWith("origin/")
    ? baseRef.slice("origin/".length)
    : baseRef;
  return `refs/remotes/origin/${branch}`;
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
 * Validate only `checks.ratchets` from the base document so unrelated base
 * sections cannot fail the check.
 * @param {string} jsonText
 * @param {string} source
 */
function loadBaseRatchets(jsonText, source) {
  const parsed = JSON.parse(jsonText);
  const ratchets = parsed?.checks?.ratchets;
  return loadConfig({
    raw: {
      schemaVersion: parsed?.schemaVersion,
      ...(ratchets === undefined ? {} : { checks: { ratchets } }),
    },
    sourcePath: source,
  });
}

/**
 * Merge findings from the base and head settings, blocking on either, so a
 * head can tighten its limits but never loosen them.
 * @template {{
 *   readonly ok: boolean;
 *   readonly blockingFindings: readonly { rule: string; file: string; line?: number }[];
 *   readonly advisoryFindings: readonly { rule: string; file: string; line?: number }[];
 *   readonly summaryMarkdown: string;
 *   readonly report: unknown;
 * }} R
 * @param {R} baseResult
 * @param {R} headResult
 * @returns {R}
 */
export function strictestResult(baseResult, headResult) {
  const key = (f) => `${f.rule}\0${f.file}\0${String(f.line ?? "")}`;
  const blockingKeys = new Set(baseResult.blockingFindings.map(key));
  const extraBlocking = headResult.blockingFindings.filter(
    (f) => !blockingKeys.has(key(f)),
  );
  for (const f of extraBlocking) blockingKeys.add(key(f));
  const advisoryKeys = new Set(baseResult.advisoryFindings.map(key));
  const extraAdvisory = headResult.advisoryFindings.filter(
    (f) => !advisoryKeys.has(key(f)) && !blockingKeys.has(key(f)),
  );
  if (extraBlocking.length === 0 && extraAdvisory.length === 0) {
    return baseResult;
  }
  const advisoryFindings = baseResult.advisoryFindings.filter(
    (f) => !blockingKeys.has(key(f)),
  );
  return Object.freeze({
    ...baseResult,
    ok: baseResult.ok && extraBlocking.length === 0,
    blockingFindings: Object.freeze([
      ...baseResult.blockingFindings,
      ...extraBlocking,
    ]),
    advisoryFindings: Object.freeze([...advisoryFindings, ...extraAdvisory]),
    report:
      baseResult.ok && extraBlocking.length > 0
        ? headResult.report
        : baseResult.report,
    summaryMarkdown: `${baseResult.summaryMarkdown}\n${headResult.summaryMarkdown}`,
  });
}

/**
 * @param {string} rootDir
 * @param {string | undefined} explicitPath
 */
export function loadWorkingTreeConfig(rootDir, explicitPath) {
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
  return { config: loadBaseRatchets(jsonText, source), source };
}
