/**
 * 22-family Ruff Python static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseRuffJsonFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import {
  assertProcessSucceeded,
  assertValidJsonPayload,
  hasCommand,
} from "./npm-provisioner.mjs";

const PINNED_RUFF_VERSION = "0.16.10";
const COMPLEXITY_RULE_CODES = Object.freeze(["C901", "PLR0913"]);
const MIN_RUFF_PYTHON_MINOR = 7;
const MAX_RUFF_PYTHON_MINOR = 15;
const MAX_EXTEND_DEPTH = 10;

/**
 * Find the closing index of `delim` (`"""` or `'''`) in `line` starting at `from`, or -1.
 * @param {string} line
 * @param {string} delim
 * @param {number} from
 */
function findClosingTripleQuote(line, delim, from) {
  const escapes = delim === '"""';
  for (let i = from; i <= line.length - 3; i += 1) {
    if (escapes && line[i] === "\\") {
      i += 1;
      continue;
    }
    if (line.startsWith(delim, i)) return i;
  }
  return -1;
}

/**
 * Advance multiline TOML string state across `line`, returning the still-open triple-quote delimiter or `""`.
 * @param {string} line
 * @param {string} openQuote
 * @returns {string}
 */
function advanceMultilineState(line, openQuote) {
  if (openQuote) {
    const end = findClosingTripleQuote(line, openQuote, 0);
    if (end < 0) return openQuote;
    return advanceMultilineState(line.slice(end + 3), "");
  }
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "#") return "";
    if (ch !== '"' && ch !== "'") continue;
    const triple = ch.repeat(3);
    if (line.startsWith(triple, i)) {
      const end = findClosingTripleQuote(line, triple, i + 3);
      if (end < 0) return triple;
      i = end + 2;
      continue;
    }
    const escapes = ch === '"';
    for (i += 1; i < line.length; i += 1) {
      if (escapes && line[i] === "\\") {
        i += 1;
        continue;
      }
      if (line[i] === ch) break;
    }
  }
  return "";
}

/**
 * Extract non-comment lines belonging to `targetSection` (`""` for top-level, `"project"`, `"tool.ruff"`, etc.).
 * @param {string} content
 * @param {string} targetSection
 * @returns {string[]}
 */
function extractTomlSectionLines(content, targetSection) {
  const lines = [];
  let section = "";
  let openQuote = "";
  for (const rawLine of content.split(/\r?\n/u)) {
    if (openQuote) {
      openQuote = advanceMultilineState(rawLine, openQuote);
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const headerMatch =
      /^(\[\[?)\s*([A-Za-z0-9_-][^\],#]*?)\s*(\]\]?)\s*(?:#.*)?$/u.exec(
        trimmed,
      );
    if (headerMatch && headerMatch[1].length === headerMatch[3].length) {
      section = headerMatch[2].trim();
      continue;
    }
    if (section === targetSection) lines.push(trimmed);
    openQuote = advanceMultilineState(trimmed, "");
  }
  return lines;
}

/**
 * Read a single-line string key from extracted TOML section lines.
 * @param {readonly string[]} lines
 * @param {string} key
 * @returns {string}
 */
function readTomlStringKey(lines, key) {
  for (const line of lines) {
    const match =
      /^([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/u.exec(
        line,
      );
    if (match && match[1] === key) {
      return match[2] ?? match[3] ?? "";
    }
  }
  return "";
}

/**
 * Derive Ruff's `--target-version` token (e.g. `"py314"`) from `[project].requires-python` in `pyproject.toml`,
 * returning `""` when absent, non-Python-3, or outside Ruff's supported range.
 * @param {string} pyprojectContent
 * @returns {string}
 */
export function parseRequiresPythonTargetVersion(pyprojectContent) {
  const projectLines = extractTomlSectionLines(pyprojectContent, "project");
  const spec = readTomlStringKey(projectLines, "requires-python");
  if (!spec) return "";

  let lowerMinor = null;
  for (const clause of spec.split(",")) {
    const match =
      /^(>=|>|==|~=)\s*(\d+)(?:\.(\d+))?(?:\.(?:\d+|\*))?(?:[A-Za-z0-9._+-]*)?$/u.exec(
        clause.trim(),
      );
    if (!match) continue;
    const major = Number(match[2]);
    if (major !== 3) return "";
    const minor = match[3] === undefined ? 0 : Number(match[3]);
    lowerMinor = lowerMinor === null ? minor : Math.max(lowerMinor, minor);
  }
  if (
    lowerMinor === null ||
    lowerMinor < MIN_RUFF_PYTHON_MINOR ||
    lowerMinor > MAX_RUFF_PYTHON_MINOR
  ) {
    return "";
  }
  return `py3${lowerMinor}`;
}

/**
 * Read a regular file as UTF-8, returning `null` if missing or not a file.
 * @param {string} filePath
 * @returns {string | null}
 */
function readRegularFile(filePath) {
  if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return null;
  return fs.readFileSync(filePath, "utf8");
}

/**
 * Return true if `configPath` (or any config it `extend`s) explicitly declares `target-version`.
 * @param {string} configPath
 * @param {Set<string>} [visited]
 * @returns {boolean}
 */
function configDeclaresTargetVersion(configPath, visited = new Set()) {
  if (!configPath || visited.size >= MAX_EXTEND_DEPTH) return false;
  const resolved = path.resolve(configPath);
  if (visited.has(resolved)) return false;
  const content = readRegularFile(resolved);
  if (content === null) return false;
  visited.add(resolved);

  const section =
    path.basename(resolved) === "pyproject.toml" ? "tool.ruff" : "";
  const lines = extractTomlSectionLines(content, section);
  if (readTomlStringKey(lines, "target-version")) return true;
  const extendRel = readTomlStringKey(lines, "extend");
  if (!extendRel) return false;
  return configDeclaresTargetVersion(
    path.resolve(path.dirname(resolved), extendRel),
    visited,
  );
}

/**
 * Resolve `--target-version` from `<rootDir>/pyproject.toml` when `--config` suppresses Ruff's
 * automatic `requires-python` discovery and the resolved config chain sets no `target-version`.
 * @param {string} rootDir
 * @param {string} configPath
 * @returns {string}
 */
function resolveRuffTargetVersion(rootDir, configPath) {
  if (!configPath) return "";
  const repoPyproject = path.join(rootDir, "pyproject.toml");
  if (path.resolve(configPath) === path.resolve(repoPyproject)) return "";
  if (configDeclaresTargetVersion(configPath)) return "";
  const pyproject = readRegularFile(repoPyproject);
  return pyproject === null ? "" : parseRequiresPythonTargetVersion(pyproject);
}

/**
 * Select the Ruff config path and `--extend-select` codes for `rootDir`.
 * @param {string} rootDir
 * @param {string} standardsDir
 */
function selectRuffConfig(rootDir, standardsDir) {
  const syncedComplexity = path.join(
    rootDir,
    ".github",
    "standards",
    "ruff",
    "ruff-complexity.toml",
  );
  if (fs.existsSync(syncedComplexity)) {
    return { configPath: syncedComplexity, extendSelect: [] };
  }

  const repoRuff = path.join(rootDir, "ruff.toml");
  const repoPyproject = path.join(rootDir, "pyproject.toml");
  const hasPyprojectRuff =
    fs.existsSync(repoPyproject) &&
    /\[tool\.ruff\b/u.test(fs.readFileSync(repoPyproject, "utf8"));
  const standardsComplexity = standardsDir
    ? path.join(standardsDir, "components", "ruff", "ruff-complexity.toml")
    : "";
  const standardsRuff = standardsDir
    ? path.join(standardsDir, "ruff.toml")
    : "";

  if (fs.existsSync(repoRuff)) {
    return {
      configPath: repoRuff,
      extendSelect: standardsDir ? [...COMPLEXITY_RULE_CODES] : [],
    };
  }
  if (hasPyprojectRuff) {
    return {
      configPath: repoPyproject,
      extendSelect: standardsDir ? [...COMPLEXITY_RULE_CODES] : [],
    };
  }
  if (standardsRuff && fs.existsSync(standardsRuff)) {
    return {
      configPath: standardsRuff,
      extendSelect:
        standardsComplexity && fs.existsSync(standardsComplexity)
          ? [...COMPLEXITY_RULE_CODES]
          : [],
    };
  }
  if (standardsComplexity && fs.existsSync(standardsComplexity)) {
    return { configPath: standardsComplexity, extendSelect: [] };
  }
  return { configPath: "", extendSelect: [] };
}

/**
 * Resolve `ruff` trusted command, preferring synced `.github/standards/ruff/ruff-complexity.toml`
 * when present, or composing `--config <consumer-config> --extend-select C901,PLR0913` when downloaded.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveRuffInvocation(rootDir, standardsDir, env) {
  const cmd = hasCommand("ruff", env)
    ? ["ruff"]
    : ["uvx", `ruff@${PINNED_RUFF_VERSION}`];
  const { configPath, extendSelect } = selectRuffConfig(rootDir, standardsDir);
  const targetVersion = resolveRuffTargetVersion(rootDir, configPath);
  return { cmd, configPath, extendSelect, targetVersion };
}

/**
 * Execute `ruff check --output-format=json` over `targets` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string; readonly extendSelect: readonly string[]; readonly targetVersion?: string }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runRuff(cwd, targets, inv, env) {
  if (targets.length === 0) return [];
  const args = [...inv.cmd.slice(1), "check", "--output-format=json"];
  if (inv.configPath) args.push("--config", inv.configPath);
  if (inv.targetVersion) args.push("--target-version", inv.targetVersion);
  if (inv.extendSelect.length > 0) {
    args.push("--extend-select", inv.extendSelect.join(","));
  }
  args.push(...targets);
  const res = spawnSync(inv.cmd[0], args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("ruff", res, [0, 1]);
  assertValidJsonPayload("ruff", res.stdout || "", "array");
  return parseRuffJsonFindings(res.stdout || "", cwd);
}

/**
 * Run Ruff ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkRuff(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  /** @type {{ readonly cmd: readonly string[]; readonly configPath: string; readonly extendSelect: readonly string[]; readonly targetVersion: string } | null} */
  let inv = null;
  return runFileScopedRatchet({
    tool: "ruff",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: PY_PATTERN,
    emptyMessage: "No Python files found",
    scanDir: (cwd, targets) => {
      if (!inv) inv = resolveRuffInvocation(rootDir, standardsDir, env);
      return runRuff(cwd, targets, inv, env);
    },
  });
}
