import path from "node:path";

import { DEFAULT_STANDARDS_REPOSITORY } from "../_shared/standards-opt-in.mjs";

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
  if (trimmed.length === 0 || trimmed.includes("/") || trimmed.includes("\\")) {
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
  const baseJson = readJsonObject({
    rootDir: standardsDir,
    relativePath: STANDARDS_GLOSSARY_POLICY_PATH,
    readConfinedRegularFile,
    notify,
  });
  const basePolicy = {
    glossaryFileName: parseFileName(baseJson?.glossaryFileName, DEFAULT_GLOSSARY_FILE_NAME),
    glossaryMapFileName: parseFileName(
      baseJson?.glossaryMapFileName,
      DEFAULT_GLOSSARY_MAP_FILE_NAME,
    ),
    maxBytes: parseBoundedPositiveInt(
      baseJson?.maxBytes,
      DEFAULT_MAX_GLOSSARY_BYTES,
      "maxBytes",
      notify,
    ),
    mapMaxBytes: parseBoundedPositiveInt(
      baseJson?.mapMaxBytes,
      DEFAULT_MAP_MAX_BYTES,
      "mapMaxBytes",
      notify,
    ),
    maxTotalBytes: parseBoundedPositiveInt(
      baseJson?.maxTotalBytes,
      DEFAULT_MAX_TOTAL_GLOSSARY_BYTES,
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
    return basePolicy;
  }
  return {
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

function readGlossaryPaths({
  rootDir,
  paths,
  source,
  policy,
  readConfinedRegularFile,
  notify,
}) {
  let foundAny = false;
  let usedBytes = 0;
  const seen = new Set();
  const sections = [];

  for (const relativePath of paths) {
    const key = normalizePathKey(relativePath);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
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
      usedBytes,
      source,
      policy,
      notify,
    });
    if (!accepted) {
      continue;
    }
    usedBytes += accepted.bytes;
    if (accepted.section) {
      sections.push(accepted.section);
    }
  }
  return { foundAny, content: sections.join("\n") };
}

function readRepositoryGlossary({ rootDir, policy, readConfinedRegularFile, notify }) {
  const primaryGroup = [policy.glossaryFileName, policy.glossaryMapFileName];
  const primaryPaths = [...primaryGroup, ...policy.additionalGlossaryPaths];
  const primary = readGlossaryPaths({
    rootDir,
    paths: primaryPaths,
    source: "this repository",
    policy,
    readConfinedRegularFile,
    notify,
  });
  if (primary.foundAny) {
    return primary.content;
  }
  const fallback = readGlossaryPaths({
    rootDir,
    paths: [FALLBACK_REPOSITORY_GLOSSARY_PATH],
    source: "this repository",
    policy,
    readConfinedRegularFile,
    notify,
  });
  return fallback.content;
}

export function stageGlossaries({
  standardsDir,
  cwd,
  targetDirs,
  readConfinedRegularFile,
  stageTrustedFiles,
  stdout = process.stdout,
}) {
  const notify = (message) => {
    stdout.write(`::notice::The review runs without this glossary: ${message}\n`);
  };
  const withoutFailure = (action, fallback) => {
    try {
      return action();
    } catch (error) {
      notify(error.message);
      return fallback;
    }
  };

  const policy = withoutFailure(
    () => resolveGlossaryPolicy({ standardsDir, cwd, readConfinedRegularFile, notify }),
    {
      glossaryFileName: DEFAULT_GLOSSARY_FILE_NAME,
      glossaryMapFileName: DEFAULT_GLOSSARY_MAP_FILE_NAME,
      maxBytes: DEFAULT_MAX_GLOSSARY_BYTES,
      mapMaxBytes: DEFAULT_MAP_MAX_BYTES,
      maxTotalBytes: DEFAULT_MAX_TOTAL_GLOSSARY_BYTES,
      additionalGlossaryPaths: [],
    },
  );

  const sections = [];
  if (standardsDir) {
    const shared = withoutFailure(
      () =>
        readGlossaryPaths({
          rootDir: standardsDir,
          paths: SHARED_GLOSSARY_GROUPS[0],
          source: DEFAULT_STANDARDS_REPOSITORY,
          policy,
          readConfinedRegularFile,
          notify,
        }).content,
      "",
    );
    if (shared) {
      sections.push(shared);
    }
  }
  if (cwd) {
    const repoGlossary = withoutFailure(
      () => readRepositoryGlossary({ rootDir: cwd, policy, readConfinedRegularFile, notify }),
      "",
    );
    if (repoGlossary) {
      sections.push(repoGlossary);
    }
  }

  const content = sections.join("\n");
  if (content.length === 0) {
    return;
  }
  withoutFailure(() => {
    stageTrustedFiles({
      entries: [{ filename: GLOSSARY_OUTPUT_NAME, content }],
      targetDirs,
    });
    stdout.write(
      `collect-review-standards: staged ${GLOSSARY_OUTPUT_NAME} (bytes=${Buffer.byteLength(content, "utf8")})\n`,
    );
  });
}
