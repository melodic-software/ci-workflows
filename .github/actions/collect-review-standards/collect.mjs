import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseRawChangedFiles } from "../../scripts/stage-pr-diff-files.mjs";
import {
  DEFAULT_AUTOMATION_FILE,
  DEFAULT_SOURCE_CONTROL_FILE,
  DEFAULT_STANDARDS_REPOSITORY,
  evaluateStandardsOptIn,
} from "../_shared/standards-opt-in.mjs";
import { composeReviewCriteria, DEFAULT_CRITERIA_FILE, DEFAULT_OUTPUT_NAME } from "./compose.mjs";
import { GLOSSARY_OUTPUT_NAME, stageGlossaries } from "./glossaries.mjs";

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;
const MULTILINE_RE = /[\r\n]/u;

export { GLOSSARY_OUTPUT_NAME };

function parseSafeRelativeSegments(relativePath) {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
    throw new Error("Relative path must be a non-empty string");
  }
  if (relativePath.includes("\0")) {
    throw new Error(`Refusing path containing null byte: ${relativePath}`);
  }
  if (
    path.isAbsolute(relativePath) ||
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\") ||
    WINDOWS_DRIVE_RE.test(relativePath)
  ) {
    throw new Error(`Refusing absolute path: ${relativePath}`);
  }
  const rawSegments = relativePath.split(/[/\\]/u);
  if (rawSegments.some((segment) => segment === "..")) {
    throw new Error(`Refusing parent traversal path: ${relativePath}`);
  }
  const segments = rawSegments.filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) {
    throw new Error(`Relative path resolves to root: ${relativePath}`);
  }
  return segments;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

function findMissing({ stat, isLeaf, rootDir, relativePath }) {
  if (stat === null) return `Required regular file not found: ${relativePath} (under ${rootDir})`;
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink in confined path: ${relativePath}`);
  }
  if (isLeaf && !stat.isFile()) {
    throw new Error(`Expected regular file at: ${relativePath}`);
  }
  return isLeaf || stat.isDirectory()
    ? null
    : `Expected directory segment before required file: ${relativePath}`;
}

export function readConfinedRegularFile({ rootDir, relativePath, required = false } = {}) {
  if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
    throw new Error("rootDir must be a non-empty string");
  }
  const segments = parseSafeRelativeSegments(relativePath);
  const resolvedRoot = path.resolve(rootDir);
  const realRoot = fs.realpathSync(resolvedRoot);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

  let current = resolvedRoot;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const isLeaf = index === segments.length - 1;
    const missing = findMissing({ stat: lstatOrNull(current), isLeaf, rootDir, relativePath });
    if (missing !== null && required) throw new Error(missing);
    if (missing !== null) return null;
  }

  const realTarget = fs.realpathSync(current);
  if (!realTarget.startsWith(rootPrefix)) {
    throw new Error(`Resolved path escapes root directory: ${relativePath}`);
  }
  return fs.readFileSync(realTarget, "utf8");
}

function validateStageFilename(filename) {
  if (typeof filename !== "string" || filename.trim().length === 0) {
    throw new Error("Staged filename must be a non-empty string");
  }
  if (
    filename.includes("\0") ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename === "." ||
    filename === ".." ||
    path.basename(filename) !== filename
  ) {
    throw new Error(`Staged filename must be a single basename: ${filename}`);
  }
}

function checkEntries(entries) {
  if (!Array.isArray(entries)) {
    throw new Error("entries must be an array");
  }
  for (const entry of entries) {
    validateStageFilename(entry?.filename);
    if (typeof entry?.content !== "string") {
      throw new Error(`Staged content must be a string for ${entry?.filename}`);
    }
  }
}

function findExistingDirs(targetDirs) {
  const dirs = new Map();
  for (const rawDir of Array.isArray(targetDirs) ? targetDirs : []) {
    const trimmed = String(rawDir ?? "").trim();
    const resolved = path.resolve(trimmed);
    if (trimmed.length > 0 && !dirs.has(resolved)) dirs.set(resolved, trimmed);
  }
  return [...dirs].flatMap(([resolved, trimmed]) => {
    const stat = lstatOrNull(resolved);
    if (stat?.isSymbolicLink()) {
      throw new Error(`Refusing symlinked target directory: ${trimmed}`);
    }
    return stat?.isDirectory() ? [resolved] : [];
  });
}

function stageFile(destination, content) {
  const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink: ${destination}`);
  }
  fs.writeFileSync(destination, content, "utf8");
  return destination;
}

export function stageTrustedFiles({ entries = [], targetDirs = [] } = {}) {
  checkEntries(entries);
  const existingDirs = findExistingDirs(targetDirs);
  if (entries.length > 0 && existingDirs.length === 0) {
    throw new Error("No existing target directories available for staging trusted files");
  }
  const stagedPaths = existingDirs.flatMap((dir) =>
    entries.map(({ filename, content }) => stageFile(path.join(dir, filename), content)),
  );
  return { stagedPaths, targetDirs: existingDirs };
}

export function writeGithubOutputs({ outputFile, outputs = {} } = {}) {
  const lines = [];
  for (const [key, rawValue] of Object.entries(outputs)) {
    const value = String(rawValue ?? "");
    if (MULTILINE_RE.test(key) || MULTILINE_RE.test(value)) {
      throw new Error(`Refusing to write multiline GITHUB_OUTPUT value for "${key}"`);
    }
    lines.push(`${key}=${value}\n`);
  }
  const payload = lines.join("");
  if (outputFile) {
    fs.appendFileSync(outputFile, payload, "utf8");
  }
  return payload;
}

export function runOptIn({ env = process.env, cwd = process.cwd() } = {}) {
  const repository = String(env.REPOSITORY || "").trim();
  const automationFile = String(env.AUTOMATION_FILE || DEFAULT_AUTOMATION_FILE).trim();
  const sourceControlFile = String(env.SOURCE_CONTROL_FILE || DEFAULT_SOURCE_CONTROL_FILE).trim();
  const automationJsonText = readConfinedRegularFile({
    rootDir: cwd,
    relativePath: automationFile,
    required: false,
  });
  const yamlText = readConfinedRegularFile({
    rootDir: cwd,
    relativePath: sourceControlFile,
    required: false,
  });
  const result = evaluateStandardsOptIn({
    repository,
    automationJsonText,
    yamlText,
  });
  writeGithubOutputs({
    outputFile: env.GITHUB_OUTPUT,
    outputs: {
      "opted-in": String(result.optedIn),
      reason: result.reason,
    },
  });
  process.stdout.write(
    `collect-review-standards: opt-in=${result.optedIn} (reason=${result.reason}, repository=${repository || "unknown"})\n`,
  );
  return result;
}

function resolveChangedFiles(env) {
  const explicit = splitLines(env.CHANGED_FILES);
  if (explicit.length > 0) {
    return explicit;
  }
  const rawFile = String(env.RAW_FILE || "").trim();
  if (rawFile.length === 0) {
    return null;
  }
  try {
    const parsed = parseRawChangedFiles(rawFile, {
      includeRenameSource: true,
      requireFile: false,
    });
    return parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

const trimmed = (value) => String(value || "").trim();

const splitLines = (value) =>
  String(value || "")
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

function readOrgCriteria(standardsDir, criteriaFile) {
  if (standardsDir.length === 0) {
    throw new Error("STANDARDS_DIR is required when OPTED_IN is true");
  }
  const text = readConfinedRegularFile({
    rootDir: standardsDir,
    relativePath: criteriaFile,
    required: true,
  });
  if (text.trim().length === 0) {
    throw new Error(`Standards criteria file ${criteriaFile} is empty in ${standardsDir}`);
  }
  return text;
}

function stageCriteria({ content, mode, env, targetDirs }) {
  const filename = trimmed(env.OUTPUT_NAME || DEFAULT_OUTPUT_NAME);
  const criteriaStaged = mode !== "none";
  const staged = criteriaStaged
    ? stageTrustedFiles({ entries: [{ filename, content }], targetDirs })
    : { stagedPaths: [], targetDirs: [] };
  process.stdout.write(
    `collect-review-standards: ${criteriaStaged ? "staged" : "skipped"} ${filename} (mode=${mode}, standards_sha=${trimmed(env.STANDARDS_SHA) || "none"}, bytes=${Buffer.byteLength(content, "utf8")}, targets=${staged.targetDirs.length})\n`,
  );
  return { criteriaStaged, ...staged };
}

export async function runStage({ env = process.env, cwd = process.cwd() } = {}) {
  const optedIn = trimmed(env.OPTED_IN) === "true";
  const standardsDir = trimmed(env.STANDARDS_DIR);
  const criteriaFile = trimmed(env.CRITERIA_FILE || DEFAULT_CRITERIA_FILE);
  const targetDirs = splitLines(env.TARGET_DIRS);
  const changedFiles = resolveChangedFiles(env);
  const { content, mode } = composeReviewCriteria({
    orgText: optedIn ? readOrgCriteria(standardsDir, criteriaFile) : null,
    repoText: readConfinedRegularFile({
      rootDir: cwd,
      relativePath: criteriaFile,
      required: false,
    }),
    isSelfRepo:
      trimmed(env.REPOSITORY).toLowerCase() === DEFAULT_STANDARDS_REPOSITORY.toLowerCase(),
  });
  const {
    criteriaStaged,
    stagedPaths,
    targetDirs: stagedDirs,
  } = stageCriteria({
    content,
    mode,
    env,
    targetDirs,
  });

  await stageGlossaries({
    standardsDir: optedIn && standardsDir,
    cwd,
    targetDirs,
    changedFiles,
    readConfinedRegularFile,
    stageTrustedFiles,
  });

  writeGithubOutputs({
    outputFile: env.GITHUB_OUTPUT,
    outputs: {
      "criteria-staged": String(criteriaStaged),
      "criteria-mode": mode,
    },
  });

  return {
    criteriaStaged,
    mode,
    content,
    stagedPaths,
    targetDirs: stagedDirs,
  };
}

function isEntrypoint() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isEntrypoint()) {
  const subcommand = process.argv[2];
  if (subcommand === "opt-in") {
    runOptIn();
  } else if (subcommand === "stage") {
    await runStage();
  } else {
    throw new Error(
      `Unsupported collect-review-standards subcommand: ${subcommand || "(missing)"}`,
    );
  }
}
