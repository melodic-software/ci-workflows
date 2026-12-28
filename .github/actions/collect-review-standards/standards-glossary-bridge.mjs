import fs from "node:fs";
import path from "node:path";

import loadStandardsModuleHelper from "../../scripts/load-standards-module.cjs";

const { loadStandardsModuleFromRoot } = loadStandardsModuleHelper;

const STANDARDS_POLICY_REL = "components/glossary-policy/policy.json";
const STANDARDS_CONFIG_LIB_REL = "components/glossary-policy/lib/config.mjs";
const STANDARDS_STAGE_LIB_REL = "components/glossary-policy/lib/stage-budget.mjs";
const FALLBACK_REPOSITORY_GLOSSARY_PATH = "docs/glossary.md";
const CONTROL_CHAR_PATTERN = /[\p{Cc}]/u;

function statConfinedSegment(currentPath, relativePath, isLeaf) {
  let stat;
  try {
    stat = fs.lstatSync(currentPath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink in standards module path: ${relativePath}`);
  }
  return isLeaf ? stat.isFile() : stat.isDirectory();
}

function resolveConfinedModulePath(rootDir, relativePath) {
  const resolvedRoot = path.resolve(rootDir);
  const realRoot = fs.realpathSync(resolvedRoot);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const segments = relativePath.split("/");
  let current = resolvedRoot;

  for (let idx = 0; idx < segments.length; idx += 1) {
    current = path.join(current, segments[idx]);
    if (!statConfinedSegment(current, relativePath, idx === segments.length - 1)) {
      return null;
    }
  }

  const realTarget = fs.realpathSync(current);
  if (!realTarget.startsWith(rootPrefix)) {
    throw new Error(`Resolved standards module escapes root directory: ${relativePath}`);
  }
  return realTarget;
}

export function loadStandardsGlossaryModules({ standardsDir, notify }) {
  if (!standardsDir) {
    return null;
  }
  try {
    const configPath = resolveConfinedModulePath(standardsDir, STANDARDS_CONFIG_LIB_REL);
    const stagePath = resolveConfinedModulePath(standardsDir, STANDARDS_STAGE_LIB_REL);
    if (!configPath || !stagePath) {
      return null;
    }
    const configMod = loadStandardsModuleFromRoot(standardsDir, STANDARDS_CONFIG_LIB_REL)?.module;
    const stageMod = loadStandardsModuleFromRoot(standardsDir, STANDARDS_STAGE_LIB_REL)?.module;
    if (
      typeof configMod?.loadConfig !== "function" ||
      typeof stageMod?.stageGlossaries !== "function"
    ) {
      return null;
    }
    return {
      loadConfig: configMod.loadConfig,
      stageGlossaries: stageMod.stageGlossaries,
      STAGE_MODES: stageMod.STAGE_MODES ?? { FULL: "full", COMPACT: "compact" },
      OMISSION_REASONS: stageMod.OMISSION_REASONS ?? {
        OVER_FILE_BUDGET: "over-file-budget",
        OVER_TOTAL_BUDGET: "over-total-budget",
      },
    };
  } catch (error) {
    notify(error instanceof Error ? error.message : String(error));
    return null;
  }
}

function normalizeRelativePath(rawPath) {
  return rawPath.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
}

function sanitizeConfigPath(value, fallback, fieldName, notify) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return fallback;
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    notify(`ignoring ${fieldName} with control characters`);
    return fallback;
  }
  return normalizeRelativePath(value);
}

function sanitizeConfigPaths(config, fallbackPolicy, notify) {
  const glossaryFileName = sanitizeConfigPath(
    config.glossaryFileName,
    fallbackPolicy.glossaryFileName,
    "glossaryFileName",
    notify,
  );
  const glossaryMapFileName = sanitizeConfigPath(
    config.glossaryMapFileName,
    fallbackPolicy.glossaryMapFileName,
    "glossaryMapFileName",
    notify,
  );
  const glossaryMapPath = config.glossaryMapPath
    ? sanitizeConfigPath(config.glossaryMapPath, glossaryMapFileName, "glossaryMapPath", notify)
    : null;
  const rawAdditional = Array.isArray(config.additionalGlossaryPaths)
    ? config.additionalGlossaryPaths
    : [];
  const additionalGlossaryPaths = [];
  for (const entry of rawAdditional) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      continue;
    }
    if (CONTROL_CHAR_PATTERN.test(entry)) {
      notify("ignoring additionalGlossaryPaths entry with control characters");
      continue;
    }
    additionalGlossaryPaths.push(normalizeRelativePath(entry));
  }
  return {
    ...config,
    glossaryFileName,
    glossaryMapFileName,
    glossaryMapPath,
    additionalGlossaryPaths,
  };
}

function collectAncestorGlossaryCandidates(changedFiles, glossaryFileName) {
  const candidates = [];
  for (const rawPath of changedFiles) {
    const normalized = rawPath.replaceAll("\\", "/").replace(/^\.\//u, "");
    let dir = path.posix.dirname(normalized);
    while (dir && dir !== "." && dir !== "/") {
      candidates.push(`${dir}/${glossaryFileName}`);
      const parent = path.posix.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  return candidates;
}

function probeConfinedFiles({ rootDir, candidates, readConfinedRegularFile, notify }) {
  const contents = new Map();
  for (const rawRel of candidates) {
    const rel = normalizeRelativePath(rawRel);
    if (!rel || contents.has(rel)) {
      continue;
    }
    try {
      const text = readConfinedRegularFile({ rootDir, relativePath: rel, required: false });
      if (text !== null) {
        contents.set(rel, text);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error));
    }
  }
  return contents;
}

async function resolveStandardsRepoConfig({
  cwd,
  standardsDir,
  standardsModules,
  fallbackPolicy,
  readConfinedRegularFile,
  notify,
}) {
  const resolvedRoot = path.resolve(cwd);
  const policyAbsPath = path.join(path.resolve(standardsDir), STANDARDS_POLICY_REL);
  const readFile = async (absPath) => {
    const normalized = path.resolve(absPath);
    if (normalized === policyAbsPath) {
      return readConfinedRegularFile({
        rootDir: standardsDir,
        relativePath: STANDARDS_POLICY_REL,
        required: false,
      });
    }
    const rel = path.relative(resolvedRoot, normalized).replaceAll("\\", "/");
    return readConfinedRegularFile({ rootDir: cwd, relativePath: rel, required: false });
  };
  try {
    const loaded = await standardsModules.loadConfig({
      repoRoot: resolvedRoot,
      defaultPolicyPath: policyAbsPath,
      readFile,
    });
    return sanitizeConfigPaths(loaded, fallbackPolicy, notify);
  } catch (error) {
    notify(error instanceof Error ? error.message : String(error));
    return sanitizeConfigPaths(fallbackPolicy, fallbackPolicy, notify);
  }
}

function maybeAddFallbackGlossary({
  cwd,
  rootPath,
  mapPath,
  fileContents,
  readConfinedRegularFile,
  notify,
}) {
  if (fileContents.has(rootPath) || fileContents.has(mapPath)) {
    return [];
  }
  const fallbackFiles = probeConfinedFiles({
    rootDir: cwd,
    candidates: [FALLBACK_REPOSITORY_GLOSSARY_PATH],
    readConfinedRegularFile,
    notify,
  });
  if (!fallbackFiles.has(FALLBACK_REPOSITORY_GLOSSARY_PATH)) {
    return [];
  }
  fileContents.set(
    FALLBACK_REPOSITORY_GLOSSARY_PATH,
    fallbackFiles.get(FALLBACK_REPOSITORY_GLOSSARY_PATH),
  );
  return [FALLBACK_REPOSITORY_GLOSSARY_PATH];
}

function notifyBudgetOmissions({
  omitted,
  fileContents,
  mapPath,
  config,
  omissionReasons,
  notify,
}) {
  const { OVER_FILE_BUDGET, OVER_TOTAL_BUDGET } = omissionReasons;
  for (const item of omitted) {
    if (item.reason !== OVER_FILE_BUDGET && item.reason !== OVER_TOTAL_BUDGET) {
      continue;
    }
    const bytes = Buffer.byteLength(fileContents.get(item.path) ?? "", "utf8");
    const fileLimit = item.path === mapPath ? config.mapMaxBytes : config.maxBytes;
    const limit = item.reason === OVER_TOTAL_BUDGET ? config.maxTotalBytes : fileLimit;
    notify(`${item.path} has ${bytes} bytes, more than the limit of ${limit}`);
  }
}

function formatStagedSections(staged, compactMode) {
  const sections = [];
  const compactPaths = [];
  for (const entry of staged) {
    const trimmed = entry.content.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (entry.mode === compactMode) {
      compactPaths.push(entry.path);
    }
    sections.push(`<!-- this repository: ${entry.path} -->\n\n${trimmed}\n`);
  }
  return { content: sections.join("\n"), compactPaths };
}

export async function stageRepoGlossariesWithStandards({
  cwd,
  standardsDir,
  standardsModules,
  fallbackPolicy,
  changedFiles,
  readConfinedRegularFile,
  notify,
}) {
  const config = await resolveStandardsRepoConfig({
    cwd,
    standardsDir,
    standardsModules,
    fallbackPolicy,
    readConfinedRegularFile,
    notify,
  });

  const rootPath = config.glossaryFileName;
  const mapPath = config.glossaryMapPath || config.glossaryMapFileName;
  const additional = config.additionalGlossaryPaths;
  const hasChangedFiles = Array.isArray(changedFiles) && changedFiles.length > 0;
  const ancestorCandidates = hasChangedFiles
    ? collectAncestorGlossaryCandidates(changedFiles, rootPath)
    : [];

  const fileContents = probeConfinedFiles({
    rootDir: cwd,
    candidates: [rootPath, mapPath, ...additional, ...ancestorCandidates],
    readConfinedRegularFile,
    notify,
  });
  const extraChanged = maybeAddFallbackGlossary({
    cwd,
    rootPath,
    mapPath,
    fileContents,
    readConfinedRegularFile,
    notify,
  });

  const effectiveConfig =
    extraChanged.length > 0
      ? { ...config, additionalGlossaryPaths: [...new Set([...additional, ...extraChanged])] }
      : config;
  const baseScope = hasChangedFiles ? [...changedFiles, ...additional] : additional;
  const effectiveChangedFiles = [...new Set([...baseScope, ...extraChanged])];

  const result = await standardsModules.stageGlossaries({
    trackedPaths: [...fileContents.keys()],
    changedFiles: effectiveChangedFiles,
    config: effectiveConfig,
    readFilePort: async (relPath) => fileContents.get(relPath) ?? null,
    maxTotalBytes: effectiveConfig.maxTotalBytes,
  });
  if (
    !result ||
    !Array.isArray(result.staged) ||
    !result.telemetry ||
    !Array.isArray(result.telemetry.omitted)
  ) {
    throw new Error("standards stageGlossaries returned an invalid result shape");
  }

  notifyBudgetOmissions({
    omitted: result.telemetry.omitted,
    fileContents,
    mapPath,
    config: effectiveConfig,
    omissionReasons: standardsModules.OMISSION_REASONS,
    notify,
  });
  const formatted = formatStagedSections(result.staged, standardsModules.STAGE_MODES.COMPACT);
  return { ...formatted, reason: result.telemetry.reason };
}
