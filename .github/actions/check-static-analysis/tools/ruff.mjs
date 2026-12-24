import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseRuffJsonFindings } from "#automation-core/checks";
import { shellQuote } from "#scripts/merge-action-options";

import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { RUFF_PATTERN } from "./git-snapshots.mjs";
import { assertValidJsonPayload, runScanner } from "./npm-provisioner.mjs";
import { readActionVersion, resolveUvTool } from "./pinned-tool.mjs";

export const RUFF = { binary: "ruff", version: readActionVersion("ruff") };
const COMPLEXITY_RULE_CODES = Object.freeze(["C901", "PLR0913"]);
const LINT_CODES_BY_FORMAT_CODE = Object.freeze({
  "invalid-syntax": ["invalid-syntax"],
  io: ["E902", "invalid-syntax"],
});
const MIN_RUFF_PYTHON_MINOR = 7;
const MAX_RUFF_PYTHON_MINOR = 15;
const MAX_EXTEND_DEPTH = 10;

function findClosingQuote(line, delim, from) {
  const escapes = delim.startsWith('"');
  for (let i = from; i <= line.length - delim.length; i += 1) {
    if (escapes && line[i] === "\\") {
      i += 1;
      continue;
    }
    if (line.startsWith(delim, i)) return i;
  }
  return -1;
}

const isQuote = (ch) => ch === '"' || ch === "'";

function advanceMultilineState(line, openQuote) {
  if (openQuote) {
    const end = findClosingQuote(line, openQuote, 0);
    if (end < 0) return openQuote;
    return advanceMultilineState(line.slice(end + 3), "");
  }
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "#") return "";
    if (!isQuote(ch)) continue;
    const triple = ch.repeat(3);
    const delim = line.startsWith(triple, i) ? triple : ch;
    const end = findClosingQuote(line, delim, i + delim.length);
    if (end < 0) return delim === triple ? triple : "";
    i = end + delim.length - 1;
  }
  return "";
}

function unescapeTomlBasicString(raw) {
  return raw.replace(/\\(["\\])/gu, "$1");
}

const skipSpaces = (text, from) => from + /^\s*/u.exec(text.slice(from))[0].length;

function readTomlKeySegment(rawKey, start) {
  const quote = rawKey[start];
  if (isQuote(quote)) {
    const end = findClosingQuote(rawKey, quote, start + 1);
    if (end < 0) return null;
    const body = rawKey.slice(start + 1, end);
    return { segment: quote === '"' ? unescapeTomlBasicString(body) : body, next: end + 1 };
  }
  const bare = /^[A-Za-z0-9_-]+/u.exec(rawKey.slice(start));
  return bare && { segment: bare[0], next: start + bare[0].length };
}

function parseTomlKeyPath(rawKey) {
  const segments = [];
  let i = 0;
  while (i < rawKey.length) {
    const key = readTomlKeySegment(rawKey, skipSpaces(rawKey, i));
    if (key === null) return null;
    segments.push(key.segment);
    i = skipSpaces(rawKey, key.next);
    if (i < rawKey.length && rawKey[i] !== ".") return null;
    i += 1;
  }
  return segments.length > 0 ? segments.join(".") : null;
}

function parseTomlStringValue(rawValue) {
  const tripleBasic = /^"""((?:[^"\\]|\\.|"(?!""))*)"""\s*(?:#.*)?$/u.exec(rawValue);
  if (tripleBasic) return unescapeTomlBasicString(tripleBasic[1]);
  const tripleLiteral = /^'''((?:[^']|'(?!''))*)'''\s*(?:#.*)?$/u.exec(rawValue);
  if (tripleLiteral) return tripleLiteral[1];
  const basic = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/u.exec(rawValue);
  if (basic) return unescapeTomlBasicString(basic[1]);
  const literal = /^'([^']*)'\s*(?:#.*)?$/u.exec(rawValue);
  if (literal) return literal[1];
  return null;
}

function splitTomlAssignment(line) {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "#") return null;
    if (ch === "=") return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
    if (isQuote(ch)) {
      i = findClosingQuote(line, ch, i + 1);
      if (i < 0) return null;
    }
  }
  return null;
}

function parseTomlTableHeader(line) {
  const match = /^(\[\[?)([\s\S]+?)(\]\]?)\s*(?:#.*)?$/u.exec(line);
  if (!match || match[1].length !== match[3].length) return null;
  return parseTomlKeyPath(match[2].trim());
}

function addTomlStringEntry(entries, section, line) {
  const assignment = splitTomlAssignment(line);
  if (assignment === null) return;
  const keyPath = parseTomlKeyPath(assignment[0]);
  const value = parseTomlStringValue(assignment[1]);
  if (keyPath === null || value === null) return;
  const fullKey = section ? `${section}.${keyPath}` : keyPath;
  if (!entries.has(fullKey)) entries.set(fullKey, value);
}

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
    addTomlStringEntry(entries, section, trimmed);
    openQuote = advanceMultilineState(trimmed, "");
  }
  return entries;
}

export function parseRequiresPythonTargetVersion(pyprojectContent) {
  const spec = parseTomlStringEntries(pyprojectContent).get("project.requires-python") ?? "";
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

export function readRegularFile(filePath) {
  if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return null;
  return fs.readFileSync(filePath, "utf8");
}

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
      if (op === "-") return value === undefined ? fallback : value;
      return value === undefined ? match : value;
    },
  );
}

const ruffKeyPrefix = (file) => (path.basename(file) === "pyproject.toml" ? "tool.ruff." : "");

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

export function resolveRuffTargetVersion(rootDir, configPath, env) {
  if (!configPath) return "";
  const repoPyproject = path.join(rootDir, "pyproject.toml");
  if (path.resolve(configPath) === path.resolve(repoPyproject)) return "";
  if (configSetsPythonVersion(configPath, env)) return "";
  const pyproject = readRegularFile(repoPyproject);
  return pyproject === null ? "" : parseRequiresPythonTargetVersion(pyproject);
}

function findOwnRuffConfig(rootDir) {
  const repoRuff = path.join(rootDir, "ruff.toml");
  const repoPyproject = path.join(rootDir, "pyproject.toml");
  const hasPyprojectRuff =
    fs.existsSync(repoPyproject) && /\[tool\.ruff\b/u.test(fs.readFileSync(repoPyproject, "utf8"));
  if (fs.existsSync(repoRuff)) return repoRuff;
  return hasPyprojectRuff ? repoPyproject : "";
}

function findInStandards(standardsDir, ...parts) {
  const file = standardsDir ? path.join(standardsDir, ...parts) : "";
  return file && fs.existsSync(file) ? file : "";
}

function selectRuffConfig(rootDir, standardsDir) {
  const complexityRulesIf = (isAvailable) => (isAvailable ? [...COMPLEXITY_RULE_CODES] : []);
  const ownConfig = findOwnRuffConfig(rootDir);
  if (ownConfig) return { configPath: ownConfig, extendSelect: complexityRulesIf(standardsDir) };
  const complexity = findInStandards(standardsDir, "components", "ruff", "ruff-complexity.toml");
  const standardsRuff = findInStandards(standardsDir, "ruff.toml");
  return standardsRuff
    ? { configPath: standardsRuff, extendSelect: complexityRulesIf(complexity) }
    : { configPath: complexity, extendSelect: [] };
}

export function resolveRuffInvocation(rootDir, standardsDir, env) {
  const cmd = resolveUvTool(RUFF, env);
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
  const fromStandards = standardsDir !== "" && inv.configPath.startsWith(standardsDir);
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
  return `File is not formatted. Fix: run \`${command}\`${setup}. Not a fix: a \`# fmt: off\` comment, excluding the file or turning Ruff off.`;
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

function runRuffCheck(cwd, targets, inv, env) {
  const command = [...inv.cmd, "check", "--output-format=json", ...resolvedSettingsArgs(inv)];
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
        (lint) => lint.file === file && LINT_CODES_BY_FORMAT_CODE[code]?.includes(lint.code),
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
  const version = /^linter\.unresolved_target_version = 3\.(\d+)$/mu.exec(stdout);
  return version ? Number(version[1]) : undefined;
}

function resolveJudgedInvocation(cwd, file, judged) {
  const { standardsDir, env, changedMinor } = judged;
  const inv = resolveRuffInvocation(cwd, standardsDir, env);
  const isRaised =
    inv.configPath !== "" &&
    changedMinor !== undefined &&
    changedMinor > readTargetMinor(cwd, file, inv, env);
  return isRaised ? { ...inv, targetVersion: `py3${String(changedMinor)}` } : inv;
}

export function checkRuff(ctx) {
  const { rootDir, env, standardsDir, snapshot } = ctx;
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "ruff",
    isConfig: (file) => /(?:^|\/)(?:\.?ruff[^/]*|pyproject)\.toml$/u.test(file),
    listExtended: ({ file, text, folders }) => {
      const extended = parseTomlStringEntries(text).get(`${ruffKeyPrefix(file)}extend`);
      return extended === undefined
        ? []
        : folders.map((folder) => path.posix.join(folder, extended));
    },
    isUnusedSuppression: ({ code, message }) =>
      code === "RUF100" && message.includes("(non-enabled: "),
    readChange: () => ({
      changedMinor: readTargetMinor(
        rootDir,
        snapshot.repoFiles.find((file) => RUFF_PATTERN.test(file)),
        resolveRuffInvocation(rootDir, standardsDir, env),
        env,
      ),
    }),
    filePattern: RUFF_PATTERN,
    emptyMessage: "No Python files found",
    scanDir: (cwd, targets, judged) => {
      if (targets.length === 0) return [];
      const inv = resolveJudgedInvocation(cwd, targets[0], judged);
      const lintFindings = runRuffCheck(cwd, targets, inv, env);
      const formatFindings = runRuffFormat(cwd, targets, inv, env, standardsDir);
      return [...lintFindings, ...withoutLintDuplicates(formatFindings, lintFindings)];
    },
  });
}
