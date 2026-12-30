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
const CONTROL_CHAR_PATTERN = /[\p{Cc}]/u;

function buildDefaultPolicy() {
  return {
    glossaryFileName: DEFAULT_GLOSSARY_FILE_NAME,
    glossaryMapFileName: DEFAULT_GLOSSARY_MAP_FILE_NAME,
    additionalGlossaryPaths: [],
  };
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
    additionalGlossaryPaths: [],
  };

  const repoJson = readJsonObject({
    rootDir: cwd,
    relativePath: REPO_GLOSSARY_POLICY_PATH,
    readConfinedRegularFile,
    notify,
  });
  if (!repoJson) {
    return basePolicy;
  }
  return {
    glossaryFileName: parseFileName(repoJson.glossaryFileName, basePolicy.glossaryFileName),
    glossaryMapFileName: parseFileName(
      repoJson.glossaryMapFileName,
      basePolicy.glossaryMapFileName,
    ),
    additionalGlossaryPaths: parseAdditionalPaths(repoJson.additionalGlossaryPaths, notify),
  };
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

function collectGlossaryPaths({ rootDir, paths, source, readConfinedRegularFile, notify, state }) {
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
    const trimmed = text?.trim();
    if (trimmed) {
      state.sections.push(`<!-- ${source}: ${relativePath} -->\n\n${trimmed}\n`);
    }
  }
  return foundAny;
}

function readRepositoryGlossary({ rootDir, policy, readConfinedRegularFile, notify }) {
  const state = { seen: new Set(), sections: [] };
  const primaryFound = collectGlossaryPaths({
    rootDir,
    paths: [policy.glossaryFileName, policy.glossaryMapFileName],
    source: "this repository",
    readConfinedRegularFile,
    notify,
    state,
  });
  if (!primaryFound) {
    collectGlossaryPaths({
      rootDir,
      paths: [FALLBACK_REPOSITORY_GLOSSARY_PATH],
      source: "this repository",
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
  const repoPolicy = withoutFailure(
    () => resolveGlossaryPolicy({ standardsDir, cwd, readConfinedRegularFile, notify }),
    fallbackPolicy,
  );
  const standardsModules = loadStandardsGlossaryModules({ standardsDir, notify });

  const sections = [];
  if (standardsDir) {
    const shared = withoutFailure(() => {
      const state = { seen: new Set(), sections: [] };
      collectGlossaryPaths({
        rootDir: standardsDir,
        paths: SHARED_GLOSSARY_GROUPS[0],
        source: DEFAULT_STANDARDS_REPOSITORY,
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
      ? await withoutFailureAsync(
          () =>
            stageRepoGlossariesWithStandards({
              cwd,
              standardsDir,
              standardsModules,
              fallbackPolicy: repoPolicy,
              changedFiles,
              readConfinedRegularFile,
              notify,
            }),
          null,
        )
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
  withoutFailure(() => {
    stageTrustedFiles({ entries: [{ filename: GLOSSARY_OUTPUT_NAME, content }], targetDirs });
    stdout.write(
      `collect-review-standards: staged ${GLOSSARY_OUTPUT_NAME} (bytes=${Buffer.byteLength(content, "utf8")})\n`,
    );
  });
}
