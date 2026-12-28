import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_AUTOMATION_FILE,
  DEFAULT_SOURCE_CONTROL_FILE,
  DEFAULT_STANDARDS_REPOSITORY,
  evaluateStandardsOptIn,
} from "../_shared/standards-opt-in.mjs";
import { composeReviewCriteria, DEFAULT_CRITERIA_FILE, DEFAULT_OUTPUT_NAME } from "./compose.mjs";

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;
const MULTILINE_RE = /[\r\n]/u;
export const GLOSSARY_OUTPUT_NAME = "glossary.md";
const SHARED_GLOSSARY_GROUPS = [["standards/process/automation-glossary.md"]];
const REPOSITORY_GLOSSARY_GROUPS = [["GLOSSARY.md", "GLOSSARY-MAP.md"], ["docs/glossary.md"]];
const MAX_GLOSSARY_BYTES = 8192;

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

export function readConfinedRegularFile({ rootDir, relativePath, required = false } = {}) {
  if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
    throw new Error("rootDir must be a non-empty string");
  }
  const segments = parseSafeRelativeSegments(relativePath);
  const resolvedRoot = path.resolve(rootDir);
  const realRoot = fs.realpathSync(resolvedRoot);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

  let current = resolvedRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        if (required) {
          throw new Error(`Required regular file not found: ${relativePath} (under ${rootDir})`);
        }
        return null;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in confined path: ${relativePath}`);
    }
    const isLeaf = i === segments.length - 1;
    if (isLeaf) {
      if (!stat.isFile()) {
        throw new Error(`Expected regular file at: ${relativePath}`);
      }
    } else if (!stat.isDirectory()) {
      if (required) {
        throw new Error(`Expected directory segment before required file: ${relativePath}`);
      }
      return null;
    }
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

export function stageTrustedFiles({ entries = [], targetDirs = [] } = {}) {
  if (!Array.isArray(entries)) {
    throw new Error("entries must be an array");
  }
  for (const entry of entries) {
    validateStageFilename(entry?.filename);
    if (typeof entry?.content !== "string") {
      throw new Error(`Staged content must be a string for ${entry?.filename}`);
    }
  }

  const seenDirs = new Set();
  const existingDirs = [];
  for (const rawDir of Array.isArray(targetDirs) ? targetDirs : []) {
    const trimmed = String(rawDir ?? "").trim();
    if (trimmed.length === 0) {
      continue;
    }
    const resolved = path.resolve(trimmed);
    if (seenDirs.has(resolved)) {
      continue;
    }
    seenDirs.add(resolved);
    let lstat;
    try {
      lstat = fs.lstatSync(resolved);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        continue;
      }
      throw error;
    }
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked target directory: ${trimmed}`);
    }
    if (lstat.isDirectory()) {
      existingDirs.push(resolved);
    }
  }

  if (entries.length === 0) {
    return { stagedPaths: [], targetDirs: existingDirs };
  }
  if (existingDirs.length === 0) {
    throw new Error("No existing target directories available for staging trusted files");
  }

  const stagedPaths = [];
  for (const dir of existingDirs) {
    for (const { filename, content } of entries) {
      const destination = path.join(dir, filename);
      try {
        const destStat = fs.lstatSync(destination);
        if (destStat.isSymbolicLink()) {
          throw new Error(`Refusing to overwrite symlink: ${destination}`);
        }
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      }
      fs.writeFileSync(destination, content, "utf8");
      stagedPaths.push(destination);
    }
  }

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

function writeGlossaryNotice(message) {
  process.stdout.write(`::notice::The review runs without this glossary: ${message}\n`);
}

function readGlossaryFile({ rootDir, relativePath }) {
  try {
    const text = readConfinedRegularFile({ rootDir, relativePath });
    return { found: text !== null, text };
  } catch (error) {
    writeGlossaryNotice(error.message);
    return { found: true, text: null };
  }
}

function readGlossaryGroup({ rootDir, group, source }) {
  let foundAny = false;
  let usedBytes = 0;
  const sections = [];
  for (const relativePath of group) {
    const { found, text } = readGlossaryFile({ rootDir, relativePath });
    foundAny ||= found;
    if (text === null) {
      continue;
    }
    const bytes = Buffer.byteLength(text, "utf8");
    if (usedBytes + bytes > MAX_GLOSSARY_BYTES) {
      const detail =
        usedBytes === 0
          ? `${relativePath} has ${bytes} bytes`
          : `${relativePath} has ${bytes} bytes (total ${usedBytes + bytes} bytes)`;
      writeGlossaryNotice(`${detail}, more than the limit of ${MAX_GLOSSARY_BYTES}`);
      continue;
    }
    usedBytes += bytes;
    const trimmed = text.trim();
    if (trimmed.length > 0) {
      sections.push(`<!-- ${source}: ${relativePath} -->\n\n${trimmed}\n`);
    }
  }
  return foundAny ? sections.join("\n") : null;
}

function readGlossary({ rootDir, relativePathGroups, source }) {
  for (const group of relativePathGroups) {
    const content = readGlossaryGroup({ rootDir, group, source });
    if (content !== null) {
      return content;
    }
  }
  return "";
}

function stageGlossaries({ standardsDir, cwd, targetDirs }) {
  const withoutFailure = (action, fallback) => {
    try {
      return action();
    } catch (error) {
      writeGlossaryNotice(error.message);
      return fallback;
    }
  };
  const sources = [
    {
      rootDir: standardsDir,
      relativePathGroups: SHARED_GLOSSARY_GROUPS,
      source: DEFAULT_STANDARDS_REPOSITORY,
    },
    {
      rootDir: cwd,
      relativePathGroups: REPOSITORY_GLOSSARY_GROUPS,
      source: "this repository",
    },
  ];
  const content = sources
    .filter(({ rootDir }) => rootDir)
    .map((source) => withoutFailure(() => readGlossary(source), ""))
    .filter(Boolean)
    .join("\n");
  if (content.length === 0) {
    return;
  }
  withoutFailure(() => {
    stageTrustedFiles({
      entries: [{ filename: GLOSSARY_OUTPUT_NAME, content }],
      targetDirs,
    });
    process.stdout.write(
      `collect-review-standards: staged ${GLOSSARY_OUTPUT_NAME} (bytes=${Buffer.byteLength(content, "utf8")})\n`,
    );
  });
}

export function runStage({ env = process.env, cwd = process.cwd() } = {}) {
  const optedIn = String(env.OPTED_IN || "").trim() === "true";
  const standardsDir = String(env.STANDARDS_DIR || "").trim();
  const standardsSha = String(env.STANDARDS_SHA || "").trim();
  const repository = String(env.REPOSITORY || "").trim();
  const criteriaFile = String(env.CRITERIA_FILE || DEFAULT_CRITERIA_FILE).trim();
  const outputName = String(env.OUTPUT_NAME || DEFAULT_OUTPUT_NAME).trim();
  const targetDirs = String(env.TARGET_DIRS || "")
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  let orgText = null;
  if (optedIn) {
    if (standardsDir.length === 0) {
      throw new Error("STANDARDS_DIR is required when OPTED_IN is true");
    }
    orgText = readConfinedRegularFile({
      rootDir: standardsDir,
      relativePath: criteriaFile,
      required: true,
    });
    if (orgText.trim().length === 0) {
      throw new Error(`Standards criteria file ${criteriaFile} is empty in ${standardsDir}`);
    }
  }

  const repoText = readConfinedRegularFile({
    rootDir: cwd,
    relativePath: criteriaFile,
    required: false,
  });
  const isSelfRepo = repository.toLowerCase() === DEFAULT_STANDARDS_REPOSITORY.toLowerCase();
  const { content, mode } = composeReviewCriteria({
    orgText,
    repoText,
    isSelfRepo,
  });

  const criteriaStaged = mode !== "none";
  const { stagedPaths, targetDirs: stagedDirs } = criteriaStaged
    ? stageTrustedFiles({
        entries: [{ filename: outputName, content }],
        targetDirs,
      })
    : { stagedPaths: [], targetDirs: [] };
  process.stdout.write(
    `collect-review-standards: ${criteriaStaged ? "staged" : "skipped"} ${outputName} (mode=${mode}, standards_sha=${standardsSha || "none"}, bytes=${Buffer.byteLength(content, "utf8")}, targets=${stagedDirs.length})\n`,
  );

  stageGlossaries({ standardsDir: optedIn && standardsDir, cwd, targetDirs });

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
    runStage();
  } else {
    throw new Error(
      `Unsupported collect-review-standards subcommand: ${subcommand || "(missing)"}`,
    );
  }
}
