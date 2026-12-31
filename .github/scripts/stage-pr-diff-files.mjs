import fs from "node:fs";
import path from "node:path";

import { hasTwoPaths, rawStatus, splitCombinedDiff } from "./pr-git.mjs";

export const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

export const readJsonIfPresent = (file, fallback) =>
  file && fs.existsSync(file) ? readJson(file) : fallback;

export const tempPath = (env, key, fileName) =>
  env[key] || (env.RUNNER_TEMP ? path.join(env.RUNNER_TEMP, fileName) : "");

const usesSkipPaths = ({ authorKind }) => authorKind === "not-dependabot";

function consumeNulEntry(tokens, index, includeRenameSource) {
  const status = rawStatus(tokens[index]);
  const firstPath = tokens[index + 1] || "";
  if (!hasTwoPaths(status)) {
    return { paths: firstPath ? [firstPath] : [], skip: 1 };
  }
  const newPath = tokens[index + 2] || "";
  const paths = [];
  if (includeRenameSource && status.startsWith("R") && firstPath) {
    paths.push(firstPath);
  }
  if (newPath) paths.push(newPath);
  return { paths, skip: 2 };
}

function parseNulChangedFiles(rawText, includeRenameSource) {
  const changedFiles = [];
  const tokens = rawText.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    if (!tokens[i]?.startsWith(":")) continue;
    const { paths, skip } = consumeNulEntry(tokens, i, includeRenameSource);
    changedFiles.push(...paths);
    i += skip;
  }
  return changedFiles;
}

function parseLineChangedFiles(rawText, includeRenameSource) {
  const changedFiles = [];
  for (const line of rawText.split(/\r?\n/u).filter(Boolean)) {
    const parts = line.split("\t");
    const status = rawStatus(parts[0]);
    if (includeRenameSource && status.startsWith("R") && parts.length >= 3 && parts[1]) {
      changedFiles.push(parts[1]);
    }
    const lastPath = parts[parts.length - 1] || "";
    if (lastPath) changedFiles.push(lastPath);
  }
  return changedFiles;
}

export function parseRawChangedFiles(
  rawFile,
  { includeRenameSource = false, requireFile = false } = {},
) {
  if (!rawFile) return [];
  if (!fs.existsSync(rawFile)) {
    if (requireFile) {
      throw new Error(
        `Missing PR raw diff file at ${rawFile}; cannot evaluate review policy self-edit fail-closed.`,
      );
    }
    return [];
  }
  const rawText = fs.readFileSync(rawFile, "utf8");
  return rawText.includes("\0")
    ? parseNulChangedFiles(rawText, includeRenameSource)
    : parseLineChangedFiles(rawText, includeRenameSource);
}

function splitCombinedDiffFile(combinedFile, rawFile, numstatFile) {
  if (!combinedFile || !fs.existsSync(combinedFile)) return;
  const { raw, numstat } = splitCombinedDiff(fs.readFileSync(combinedFile));
  fs.writeFileSync(rawFile, raw);
  fs.writeFileSync(numstatFile, numstat);
}

export function handleDiffSelectPaths(env) {
  splitCombinedDiffFile(env.COMBINED_DIFF_FILE, env.RAW_FILE, env.NUMSTAT_FILE);
  fs.writeFileSync(
    env.SELECT_PAYLOAD,
    JSON.stringify({
      rawFile: env.RAW_FILE,
      numstatFile: env.NUMSTAT_FILE,
      pathsOutputFile: env.PATHS_FILE,
      renamesOutputFile: env.RENAMES_FILE,
      usesSkipPaths: usesSkipPaths(readJson(env.META_FILE)),
    }),
    "utf8",
  );
  return "";
}

export function handlePrPartitionPayload(env) {
  const metaFile = tempPath(env, "META_FILE", "pr-meta.json");
  const meta = readJson(metaFile);
  const fast = env.ALL_AI_DISABLED === "true";
  const prefixKey = env.PARTITIONS_ARTIFACT ? "partitionsArtifactName" : "partitionArtifactPrefix";
  const prefixVal = env.PARTITIONS_ARTIFACT || env.PARTITION_PREFIX;
  fs.writeFileSync(
    tempPath(env, "PARTITION_PAYLOAD", "partition-payload.json"),
    JSON.stringify({
      rawFile: tempPath(env, "RAW_FILE", "pr-raw.tsv"),
      numstatFile: tempPath(env, "NUMSTAT_FILE", "pr-numstat.tsv"),
      patchFile: fast ? "" : tempPath(env, "PATCH_FILE", "pr-full.patch"),
      requireFullPatches: !fast,
      usesSkipPaths: usesSkipPaths(meta),
      prNumber: meta.pullNumber,
      headSha: env.HEAD_SHA,
      baseRef: meta.baseRef,
      mergeBase: env.MERGE_BASE,
      title: meta.title,
      body: meta.body,
      linkedIssues: Array.isArray(meta.linkedIssues) ? meta.linkedIssues : [],
      commitsCount: meta.commitsCount,
      commitsTruncated: meta.commitsTruncated,
      contextArtifactName: env.CONTEXT_ARTIFACT,
      [prefixKey]: prefixVal,
      ...(fast
        ? {}
        : {
            contextOutDir: tempPath(env, "CONTEXT_DIR", "pr-context"),
            partitionsOutDir: tempPath(env, "PARTITIONS_OUT_DIR", "pr-partitions"),
          }),
      riskInputOutFile: tempPath(env, "RISK_FILE", "merge-risk-input.json"),
    }),
    "utf8",
  );
  if (env.OVERLAP_PAYLOAD) writeOverlapPayload(env, meta, tempPath(env, "RAW_FILE", "pr-raw.tsv"));
  return "";
}

function writeOverlapPayload(env, meta, rawFile) {
  const openData = readJsonIfPresent(env.OVERLAP_OPEN_PRS_FILE, {});
  const changedFiles = parseRawChangedFiles(rawFile);
  fs.writeFileSync(
    env.OVERLAP_PAYLOAD,
    JSON.stringify({
      prNumber: meta.pullNumber,
      changedFiles,
      openPullRequests: openData.openPullRequests || [],
    }),
    "utf8",
  );
}
