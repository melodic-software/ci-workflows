import path from "node:path";

import workflowCommands from "../../scripts/workflow-commands.cjs";
import { DEFAULT_STANDARDS_REPOSITORY } from "../_shared/standards-opt-in.mjs";
import {
  loadStandardsGlossaryModules,
  stageRepoGlossariesWithStandards,
} from "./standards-glossary-bridge.mjs";

const { escapeData } = workflowCommands;

export const GLOSSARY_OUTPUT_NAME = "glossary.md";
const SHARED_GLOSSARY_GROUPS = [["standards/process/automation-glossary.md"]];
const STANDARDS_GLOSSARY_POLICY_PATH = "components/glossary-policy/policy.json";
const REPO_GLOSSARY_POLICY_PATH = ".github/glossary-policy.json";
const DEFAULT_GLOSSARY_FILE_NAME = "GLOSSARY.md";
const DEFAULT_GLOSSARY_MAP_FILE_NAME = "GLOSSARY-MAP.md";
const FALLBACK_REPOSITORY_GLOSSARY_PATH = "docs/glossary.md";
const DEFAULT_MAX_GLOSSARY_BYTES = 8192;
const DEFAULT_MAP_MAX_BYTES = 16384;
const DEFAULT_MAX_TOTAL_GLOSSARY_BYTES = 49152;
const HARD_MAX_TOTAL_GLOSSARY_BYTES = 131072;
const CONTROL_CHAR_PATTERN = /[\p{Cc}]/u;

function buildDefaultPolicy() {
  return {
    glossaryFileName: DEFAULT_GLOSSARY_FILE_NAME,
    glossaryMapFileName: DEFAULT_GLOSSARY_MAP_FILE_NAME,
    maxBytes: DEFAULT_MAX_GLOSSARY_BYTES,
    mapMaxBytes: DEFAULT_MAP_MAX_BYTES,
    maxTotalBytes: DEFAULT_MAX_TOTAL_GLOSSARY_BYTES,
    additionalGlossaryPaths: [],
  };
}

function parseBoundedPositiveInt(value, fallback, fieldName, notify) {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    notify(`invalid ${fieldName} in glossary policy; using ${fallback}`);
    return fallback;
  }
  return Math.min(value, HARD_MAX_TOTAL_GLOSSARY_BYTES);
}

function parseFileName(value, fallback) {
  if (typeof value !== "string") {
    return fallback;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed;
}

function parseAdditionalPaths(value, notify) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    notify("invalid additionalGlossaryPaths in glossary policy; ignoring");
    return [];
  }
  const paths = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      notify("ignoring empty additionalGlossaryPaths entry");
      continue;
    }
    if (CONTROL_CHAR_PATTERN.test(entry)) {
      notify("ignoring additionalGlossaryPaths entry with control characters");
      continue;
    }
    paths.push(entry.trim());
  }
  return paths;
}

function readJsonObject({ rootDir, relativePath, readConfinedRegularFile, notify }) {
  if (!rootDir) {
    return null;
  }
  let text;
  try {
    text = readConfinedRegularFile({ rootDir, relativePath, required: false });
  } catch (error) {
    notify(error.message);
    return null;
  }
  if (text === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      notify(`${relativePath} must be a JSON object`);
      return null;
    }
    return parsed;
  } catch (error) {
    notify(`could not parse ${relativePath}: ${error.message}`);
    return null;
  }
}

function resolveGlossaryPolicy({ standardsDir, cwd, readConfinedRegularFile, notify }) {
  const defaults = buildDefaultPolicy();
  const baseJson = readJsonObject({
    rootDir: standardsDir,
    relativePath: STANDARDS_GLOSSARY_POLICY_PATH,
    readConfinedRegularFile,
    notify,
  });
  const basePolicy = {
    glossaryFileName: parseFileName(baseJson?.glossaryFileName, defaults.glossaryFileName),
    glossaryMapFileName: parseFileName(baseJson?.glossaryMapFileName, defaults.glossaryMapFileName),
    maxBytes: parseBoundedPositiveInt(baseJson?.maxBytes, defaults.maxBytes, "maxBytes", notify),
    mapMaxBytes: parseBoundedPositiveInt(
      baseJson?.mapMaxBytes,
      defaults.mapMaxBytes,
      "mapMaxBytes",
      notify,
    ),
    maxTotalBytes: parseBoundedPositiveInt(
      baseJson?.maxTotalBytes,
      defaults.maxTotalBytes,
      "maxTotalBytes",
      notify,
    ),
    additionalGlossaryPaths: [],
  };

  const repoJson = readJsonObject({
    rootDir: cwd,
    relativePath: REPO_GLOSSARY_POLICY_PATH,
    readConfinedRegularFile,
    notify,
  });
  if (!repoJson) {
    return { basePolicy, repoPolicy: basePolicy };
  }
  const repoPolicy = {
    glossaryFileName: parseFileName(repoJson.glossaryFileName, basePolicy.glossaryFileName),
    glossaryMapFileName: parseFileName(
      repoJson.glossaryMapFileName,
      basePolicy.glossaryMapFileName,
    ),
    maxBytes: parseBoundedPositiveInt(repoJson.maxBytes, basePolicy.maxBytes, "maxBytes", notify),
    mapMaxBytes: parseBoundedPositiveInt(
      repoJson.mapMaxBytes,
      basePolicy.mapMaxBytes,
      "mapMaxBytes",
      notify,
    ),
    maxTotalBytes: parseBoundedPositiveInt(
      repoJson.maxTotalBytes,
      basePolicy.maxTotalBytes,
      "maxTotalBytes",
      notify,
    ),
    additionalGlossaryPaths: parseAdditionalPaths(repoJson.additionalGlossaryPaths, notify),
  };
  return { basePolicy, repoPolicy };
}

function normalizePathKey(relativePath) {
  return relativePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function readGlossaryFile({ rootDir, relativePath, readConfinedRegularFile, notify }) {
  try {
    const text = readConfinedRegularFile({ rootDir, relativePath });
    return { found: text !== null, text };
  } catch (error) {
    notify(error.message);
    return { found: true, text: null };
  }
}

function evaluateGlossaryEntry({ relativePath, key, text, usedBytes, source, policy, notify }) {
  const bytes = Buffer.byteLength(text, "utf8");
  const fileLimit =
    path.basename(key) === policy.glossaryMapFileName ? policy.mapMaxBytes : policy.maxBytes;
  if (bytes > fileLimit) {
    notify(`${relativePath} has ${bytes} bytes, more than the limit of ${fileLimit}`);
    return null;
  }
  if (usedBytes + bytes > policy.maxTotalBytes) {
    const detail =
      usedBytes === 0
        ? `${relativePath} has ${bytes} bytes`
        : `${relativePath} has ${bytes} bytes (total ${usedBytes + bytes} bytes)`;
    notify(`${detail}, more than the limit of ${policy.maxTotalBytes}`);
    return null;
  }
  const trimmed = text.trim();
  return {
    bytes,
    section: trimmed.length > 0 ? `<!-- ${source}: ${relativePath} -->\n\n${trimmed}\n` : null,
  };
}

function collectGlossaryPaths({
  rootDir,
  paths,
  source,
  policy,
  readConfinedRegularFile,
  notify,
  state,
}) {
  let foundAny = false;
  for (const relativePath of paths) {
    const key = normalizePathKey(relativePath);
    if (state.seen.has(key)) {
      continue;
    }
    state.seen.add(key);
    const { found, text } = readGlossaryFile({
      rootDir,
      relativePath,
      readConfinedRegularFile,
      notify,
    });
    foundAny ||= found;
    if (text === null) {
      continue;
    }
    const accepted = evaluateGlossaryEntry({
      relativePath,
      key,
      text,
      usedBytes: state.usedBytes,
      source,
      policy,
      notify,
    });
    if (!accepted) {
      continue;
    }
    state.usedBytes += accepted.bytes;
    if (accepted.section) {
      state.sections.push(accepted.section);
    }
  }
  return foundAny;
}

function readRepositoryGlossary({ rootDir, policy, readConfinedRegularFile, notify }) {
  const state = { usedBytes: 0, seen: new Set(), sections: [] };
  const primaryFound = collectGlossaryPaths({
    rootDir,
    paths: [policy.glossaryFileName, policy.glossaryMapFileName],
    source: "this repository",
    policy,
    readConfinedRegularFile,
    notify,
    state,
  });
  if (!primaryFound) {
    collectGlossaryPaths({
      rootDir,
      paths: [FALLBACK_REPOSITORY_GLOSSARY_PATH],
      source: "this repository",
      policy,
      readConfinedRegularFile,
      notify,
      state,
    });
  }
  if (policy.additionalGlossaryPaths.length > 0) {
    collectGlossaryPaths({
      rootDir,
      paths: policy.additionalGlossaryPaths,
      source: "this repository",
      policy,
      readConfinedRegularFile,
      notify,
      state,
    });
  }
  return state.sections.join("\n");
}

export async function stageGlossaries({
  standardsDir,
  cwd,
  targetDirs,
  changedFiles = null,
  readConfinedRegularFile,
  stageTrustedFiles,
  stdout = process.stdout,
}) {
  const notify = (message) => {
    stdout.write(`::notice::The review runs without this glossary: ${escapeData(message)}\n`);
  };
  const withoutFailure = (action, fallback) => {
    try {
      return action();
    } catch (error) {
      notify(error.message);
      return fallback;
    }
  };
  const withoutFailureAsync = async (action, fallback) => {
    try {
      return await action();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error));
      return fallback;
    }
  };

  const fallbackPolicy = buildDefaultPolicy();
  const { basePolicy, repoPolicy } = withoutFailure(
    () => resolveGlossaryPolicy({ standardsDir, cwd, readConfinedRegularFile, notify }),
    { basePolicy: fallbackPolicy, repoPolicy: fallbackPolicy },
  );
  const standardsModules = loadStandardsGlossaryModules({ standardsDir, notify });

  const sections = [];
  const compactPaths = [];
  if (standardsDir) {
    const shared = withoutFailure(() => {
      const state = { usedBytes: 0, seen: new Set(), sections: [] };
      collectGlossaryPaths({
        rootDir: standardsDir,
        paths: SHARED_GLOSSARY_GROUPS[0],
        source: DEFAULT_STANDARDS_REPOSITORY,
        policy: basePolicy,
        readConfinedRegularFile,
        notify,
        state,
      });
      return state.sections.join("\n");
    }, "");
    if (shared) {
      sections.push(shared);
    }
  }
  if (cwd) {
    const standardsResult = standardsModules
      ? await withoutFailureAsync(async () => {
          const staged = await stageRepoGlossariesWithStandards({
            cwd,
            standardsDir,
            standardsModules,
            fallbackPolicy: repoPolicy,
            changedFiles,
            readConfinedRegularFile,
            notify,
          });
          compactPaths.push(...staged.compactPaths);
          return staged.content;
        }, null)
      : null;
    const repoGlossary =
      standardsResult === null
        ? withoutFailure(
            () =>
              readRepositoryGlossary({
                rootDir: cwd,
                policy: repoPolicy,
                readConfinedRegularFile,
                notify,
              }),
            "",
          )
        : standardsResult;
    if (repoGlossary) {
      sections.push(repoGlossary);
    }
  }

  const content = sections.join("\n");
  if (content.length === 0) {
    return;
  }
  const compactSuffix =
    compactPaths.length > 0 ? `, compact=${compactPaths.map(escapeData).join(",")}` : "";
  withoutFailure(() => {
    stageTrustedFiles({
      entries: [{ filename: GLOSSARY_OUTPUT_NAME, content }],
      targetDirs,
    });
    stdout.write(
      `collect-review-standards: staged ${GLOSSARY_OUTPUT_NAME} (bytes=${Buffer.byteLength(content, "utf8")}${compactSuffix})\n`,
    );
  });
}
