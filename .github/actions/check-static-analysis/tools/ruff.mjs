/**
 * 22-family Ruff Python static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseRuffJsonFindings } from "#automation-core/checks";
import { shellQuote } from "#scripts/merge-action-options";
import workflowYaml from "#scripts/workflow-yaml";

import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import {
  assertValidJsonPayload,
  hasCommand,
  runScanner,
} from "./npm-provisioner.mjs";

const RUFF_ACTION = path.join(import.meta.dirname, "../../ruff/action.yml");
const COMPLEXITY_RULE_CODES = Object.freeze(["C901", "PLR0913"]);
const LINT_CODE_BY_FORMAT_CODE = Object.freeze({
  "invalid-syntax": "invalid-syntax",
  io: "E902",
});
const MIN_RUFF_PYTHON_MINOR = 7;
const MAX_RUFF_PYTHON_MINOR = 15;
const MAX_EXTEND_DEPTH = 10;

function pinnedRuffVersion() {
  const action = workflowYaml.parseWorkflow(
    fs.readFileSync(RUFF_ACTION, "utf8"),
  );
  return action.inputs.version.default;
}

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
 * Unescape a TOML basic string (`"..."`) payload.
 * @param {string} raw
 */
function unescapeTomlBasicString(raw) {
  return raw.replace(/\\(["\\])/gu, "$1");
}

/**
 * Parse a TOML bare/quoted/dotted key expression into a normalized dotted path, or `null` if invalid.
 * @param {string} rawKey
 * @returns {string | null}
 */
function parseTomlKeyPath(rawKey) {
  const segments = [];
  let i = 0;
  while (i < rawKey.length) {
    while (i < rawKey.length && /\s/u.test(rawKey[i])) i += 1;
    if (i >= rawKey.length) return null;
    const ch = rawKey[i];
    if (ch === '"' || ch === "'") {
      let end = i + 1;
      while (end < rawKey.length && rawKey[end] !== ch) {
        if (ch === '"' && rawKey[end] === "\\") end += 1;
        end += 1;
      }
      if (end >= rawKey.length) return null;
      const body = rawKey.slice(i + 1, end);
      segments.push(ch === '"' ? unescapeTomlBasicString(body) : body);
      i = end + 1;
    } else {
      const bare = /^[A-Za-z0-9_-]+/u.exec(rawKey.slice(i));
      if (!bare) return null;
      segments.push(bare[0]);
      i += bare[0].length;
    }
    while (i < rawKey.length && /\s/u.test(rawKey[i])) i += 1;
    if (i >= rawKey.length) break;
    if (rawKey[i] !== ".") return null;
    i += 1;
  }
  return segments.length > 0 ? segments.join(".") : null;
}

/**
 * Parse a single-line TOML string literal (`"..."`, `'...'`, `"""..."""`, or `'''...'''`), or `null`.
 * @param {string} rawValue
 * @returns {string | null}
 */
function parseTomlStringValue(rawValue) {
  const tripleBasic = /^"""((?:[^"\\]|\\.|"(?!""))*)"""\s*(?:#.*)?$/u.exec(
    rawValue,
  );
  if (tripleBasic) return unescapeTomlBasicString(tripleBasic[1]);
  const tripleLiteral = /^'''((?:[^']|'(?!''))*)'''\s*(?:#.*)?$/u.exec(
    rawValue,
  );
  if (tripleLiteral) return tripleLiteral[1];
  const basic = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/u.exec(rawValue);
  if (basic) return unescapeTomlBasicString(basic[1]);
  const literal = /^'([^']*)'\s*(?:#.*)?$/u.exec(rawValue);
  if (literal) return literal[1];
  return null;
}

/**
 * Split a TOML key-value line on its first unquoted `=`, returning `[lhs, rhs]` or `null`.
 * @param {string} line
 * @returns {[string, string] | null}
 */
function splitTomlAssignment(line) {
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "#") return null;
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "=") {
      return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
    }
  }
  return null;
}

/**
 * Parse a TOML table header (`[...]` or `[[...]]`) into its normalized dotted section name, or `null`.
 * @param {string} line
 * @returns {string | null}
 */
function parseTomlTableHeader(line) {
  const match = /^(\[\[?)([\s\S]+?)(\]\]?)\s*(?:#.*)?$/u.exec(line);
  if (!match || match[1].length !== match[3].length) return null;
  return parseTomlKeyPath(match[2].trim());
}

/**
 * Collect single-line string key-value pairs from TOML `content`, keyed by full normalized dotted path
 * (e.g. `"project.requires-python"`, `"target-version"`, `"tool.ruff.target-version"`).
 * @param {string} content
 * @returns {Map<string, string>}
 */
export function parseTomlStringEntries(content) {
  const entries = new Map();
  let section = "";
  let openQuote = "";
  for (const rawLine of content.split(/\r?\n/u)) {
    if (openQuote) {
      openQuote = advanceMultilineState(rawLine, openQuote);
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const header = parseTomlTableHeader(trimmed);
    if (header !== null) {
      section = header;
      continue;
    }
    const assignment = splitTomlAssignment(trimmed);
    if (assignment) {
      const keyPath = parseTomlKeyPath(assignment[0]);
      const value = parseTomlStringValue(assignment[1]);
      if (keyPath !== null && value !== null) {
        const fullKey = section ? `${section}.${keyPath}` : keyPath;
        if (!entries.has(fullKey)) entries.set(fullKey, value);
      }
    }
    openQuote = advanceMultilineState(trimmed, "");
  }
  return entries;
}

/**
 * Derive Ruff's `--target-version` token (e.g. `"py314"`) from `[project].requires-python` in `pyproject.toml`,
 * returning `""` when absent, non-Python-3, or outside Ruff's supported range.
 * @param {string} pyprojectContent
 * @returns {string}
 */
export function parseRequiresPythonTargetVersion(pyprojectContent) {
  const spec =
    parseTomlStringEntries(pyprojectContent).get("project.requires-python") ??
    "";
  if (!spec) return "";

  let lowerMinor = null;
  for (const clause of spec.split(",")) {
    const match =
      /^(?!===.*\*)(?:>=|>|===?|~=)\s*(\d+)\.(\d+)(?:\.(?:\d+|\*))?(?:[A-Za-z0-9._+-]*)?$/u.exec(
        clause.trim(),
      );
    if (!match) continue;
    const major = Number(match[1]);
    if (major !== 3) return "";
    const minor = Number(match[2]);
    lowerMinor = lowerMinor === null ? minor : Math.min(lowerMinor, minor);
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
export function readRegularFile(filePath) {
  if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return null;
  return fs.readFileSync(filePath, "utf8");
}

/**
 * Expand leading `~` and `$VAR` / `${VAR}` / `${VAR:-default}` references in a Ruff `extend` path
 * using `env`, matching Ruff's `shellexpand` expansion behavior.
 * @param {string} rawPath
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function expandExtendPath(rawPath, env) {
  let expanded = rawPath;
  if (expanded === "~" || /^~[/\\]/u.test(expanded)) {
    const home = env.HOME || env.USERPROFILE || os.homedir();
    if (home) expanded = `${home}${expanded.slice(1)}`;
  }
  return expanded.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-?)(.*?))?\}|([A-Za-z_][A-Za-z0-9_]*))/gu,
    (match, braced, op, fallback, bare) => {
      const name = braced ?? bare;
      const value = env[name];
      if (op === ":-") return value ? value : fallback;
      if (op === "-") return value !== undefined ? value : fallback;
      return value !== undefined ? value : match;
    },
  );
}

const ruffKeyPrefix = (file) =>
  path.basename(file) === "pyproject.toml" ? "tool.ruff." : "";

/**
 * Return true if Ruff reads a Python version from `configPath` or any config it `extend`s.
 * @param {string} configPath
 * @param {NodeJS.ProcessEnv} env
 * @param {Set<string>} [visited]
 * @returns {boolean}
 */
function configSetsPythonVersion(configPath, env, visited = new Set()) {
  if (!configPath || visited.size >= MAX_EXTEND_DEPTH) return false;
  const resolved = path.resolve(configPath);
  if (visited.has(resolved)) return false;
  const content = readRegularFile(resolved);
  if (content === null) return false;
  visited.add(resolved);

  const prefix = ruffKeyPrefix(resolved);
  const entries = parseTomlStringEntries(content);
  if (entries.get(`${prefix}target-version`)) return true;
  if (prefix && entries.get("project.requires-python")) return true;
  const extendRel = entries.get(`${prefix}extend`) ?? "";
  if (!extendRel) return false;
  const expandedExtend = expandExtendPath(extendRel, env);
  return configSetsPythonVersion(
    path.resolve(path.dirname(resolved), expandedExtend),
    env,
    visited,
  );
}

/**
 * Resolve `--target-version` from `<rootDir>/pyproject.toml` when `--config` suppresses Ruff's
 * automatic `requires-python` discovery and the resolved config chain sets no Python version.
 * @param {string} rootDir
 * @param {string} configPath
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function resolveRuffTargetVersion(rootDir, configPath, env) {
  if (!configPath) return "";
  const repoPyproject = path.join(rootDir, "pyproject.toml");
  if (path.resolve(configPath) === path.resolve(repoPyproject)) return "";
  if (configSetsPythonVersion(configPath, env)) return "";
  const pyproject = readRegularFile(repoPyproject);
  return pyproject === null ? "" : parseRequiresPythonTargetVersion(pyproject);
}

/**
 * Select the Ruff config path and `--extend-select` codes for `rootDir`.
 * @param {string} rootDir
 * @param {string} standardsDir
 */
function selectRuffConfig(rootDir, standardsDir) {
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
 * Resolve `ruff` trusted command, composing `--config <consumer-config> --extend-select C901,PLR0913`
 * when standards is downloaded. A preset inside `rootDir` is ignored, so a pull request cannot
 * replace the one that judges it.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveRuffInvocation(rootDir, standardsDir, env) {
  const cmd = hasCommand("ruff", env)
    ? ["ruff"]
    : ["uvx", `ruff@${pinnedRuffVersion()}`];
  const { configPath, extendSelect } = selectRuffConfig(rootDir, standardsDir);
  const targetVersion = resolveRuffTargetVersion(rootDir, configPath, env);
  return { cmd, configPath, extendSelect, targetVersion };
}

function resolvedSettingsArgs({ configPath, targetVersion }) {
  return [
    ...(configPath ? ["--config", configPath] : []),
    ...(targetVersion ? ["--target-version", targetVersion] : []),
  ];
}

function describeFormatFix(rootDir, standardsDir, inv, file) {
  const fromStandards =
    standardsDir !== "" && inv.configPath.startsWith(standardsDir);
  const configPath = fromStandards
    ? `"$STANDARDS_DIR/${path.relative(standardsDir, inv.configPath)}"`
    : inv.configPath && path.relative(rootDir, inv.configPath);
  const command = [
    ...inv.cmd,
    "format",
    ...resolvedSettingsArgs({ ...inv, configPath }),
    "--",
    shellQuote(file),
  ].join(" ");
  const setup = fromStandards
    ? " with STANDARDS_DIR set to a checkout of melodic-software/standards"
    : "";
  return `File is not formatted. Fix: run \`${command}\`${setup}.`;
}

function runRuffFormat(cwd, targets, inv, env, standardsDir) {
  const findings = runScanner({
    tool: "ruff",
    command: [
      ...inv.cmd,
      "format",
      "--check",
      "--force-exclude",
      "--output-format=json",
      ...resolvedSettingsArgs(inv),
      "--",
      ...targets,
    ],
    cwd,
    env,
    findingsExitCodes: [1, 2],
    parse: ({ status, stdout, stderr }) => {
      const everyTargetExcluded = status === 0 && stdout.trim() === "";
      if (everyTargetExcluded) return [];
      assertValidJsonPayload("ruff", stdout, "array", stderr);
      return parseRuffJsonFindings(stdout, cwd);
    },
  });
  return findings.map((finding) =>
    finding.code === "unformatted"
      ? {
          ...finding,
          code: "format",
          message: describeFormatFix(cwd, standardsDir, inv, finding.file),
        }
      : finding,
  );
}

/**
 * Execute `ruff check --output-format=json` over `targets` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string; readonly extendSelect: readonly string[]; readonly targetVersion?: string }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runRuffCheck(cwd, targets, inv, env) {
  const command = [
    ...inv.cmd,
    "check",
    "--output-format=json",
    ...resolvedSettingsArgs(inv),
  ];
  if (inv.extendSelect.length > 0) {
    command.push("--extend-select", inv.extendSelect.join(","));
  }
  command.push("--", ...targets);
  return runScanner({
    tool: "ruff",
    command,
    cwd,
    env,
    findingsExitCodes: [1],
    parse: ({ stdout }) => {
      assertValidJsonPayload("ruff", stdout, "array");
      return parseRuffJsonFindings(stdout, cwd);
    },
  });
}

function withoutLintDuplicates(formatFindings, lintFindings) {
  return formatFindings.filter(
    ({ file, code }) =>
      !lintFindings.some(
        (lint) =>
          lint.file === file && lint.code === LINT_CODE_BY_FORMAT_CODE[code],
      ),
  );
}

function readTargetMinor(cwd, file, inv, env) {
  if (file === undefined) return undefined;
  const [binary, ...args] = [
    ...inv.cmd,
    "check",
    "--show-settings",
    ...resolvedSettingsArgs(inv),
    "--",
    file,
  ];
  const { stdout } = spawnSync(binary, args, { cwd, env, encoding: "utf8" });
  const version = /^linter\.unresolved_target_version = 3\.(\d+)$/mu.exec(
    stdout,
  );
  return version ? Number(version[1]) : undefined;
}

function resolveJudgedInvocation(cwd, file, judged) {
  const { standardsDir, env, changedMinor } = judged;
  const inv = resolveRuffInvocation(cwd, standardsDir, env);
  const isRaised =
    inv.configPath !== "" &&
    changedMinor !== undefined &&
    changedMinor > readTargetMinor(cwd, file, inv, env);
  return isRaised
    ? { ...inv, targetVersion: `py3${String(changedMinor)}` }
    : inv;
}

/**
 * Run Ruff ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkRuff(ctx) {
  const { rootDir, env, standardsDir, snapshot } = ctx;
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "ruff",
    isConfig: (file) => /(?:^|\/)(?:\.?ruff[^/]*|pyproject)\.toml$/u.test(file),
    listExtended: ({ file, text, folders }) => {
      const extended = parseTomlStringEntries(text).get(
        `${ruffKeyPrefix(file)}extend`,
      );
      return extended === undefined
        ? []
        : folders.map((folder) => path.posix.join(folder, extended));
    },
    isUnusedSuppression: ({ code, message }) =>
      code === "RUF100" && message.includes("(non-enabled: "),
    readChange: () => ({
      changedMinor: readTargetMinor(
        rootDir,
        snapshot.repoFiles.find((file) => PY_PATTERN.test(file)),
        resolveRuffInvocation(rootDir, standardsDir, env),
        env,
      ),
    }),
    filePattern: PY_PATTERN,
    emptyMessage: "No Python files found",
    scanDir: (cwd, targets, judged) => {
      if (targets.length === 0) return [];
      const inv = resolveJudgedInvocation(cwd, targets[0], judged);
      const lintFindings = runRuffCheck(cwd, targets, inv, env);
      const formatFindings = runRuffFormat(
        cwd,
        targets,
        inv,
        env,
        standardsDir,
      );
      return [
        ...lintFindings,
        ...withoutLintDuplicates(formatFindings, lintFindings),
      ];
    },
  });
}
