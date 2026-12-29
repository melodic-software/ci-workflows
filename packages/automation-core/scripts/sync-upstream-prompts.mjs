#!/usr/bin/env node
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { compareCodeUnits } from "#shared/kernel/index.ts";
import { sha256Hex } from "#shared/runtime/index.ts";

import {
  listRequiredUpstreamPromptFiles,
  MAX_UPSTREAM_PROMPT_BYTES,
  parseUpstreamPromptLock,
  UPSTREAM_PROMPT_LOCK_FILENAME,
  UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION,
  UPSTREAM_PROMPTS_REPOSITORY,
  verifyUpstreamPromptSnapshots,
} from "../src/capabilities/ad-hoc/index.ts";
import { readGitPrompts, readRemotePrompts } from "./upstream-prompt-source.mjs";

export const SHORT_COMMIT_LENGTH = 12;
const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_UPSTREAM_PROMPTS_DIR = resolve(HERE, "..", "prompts", "upstream");

function assertNotSymlink(filePath, label) {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink for ${label}: ${filePath}`);
  }
  return stat;
}

function makeSnapshot(fileName, buffer) {
  return {
    fileName,
    content: buffer.toString("utf8"),
    sha256: sha256Hex(buffer),
    bytes: buffer.byteLength,
  };
}

function buildLockPayload(sourceCommit, snapshotRecords) {
  const files = {};
  const sorted = [...snapshotRecords].sort((left, right) =>
    compareCodeUnits(left.fileName, right.fileName),
  );
  for (const record of sorted) {
    files[record.fileName] = {
      sourcePath: record.sourcePath,
      sha256: record.sha256,
      bytes: record.bytes,
    };
  }
  return {
    schemaVersion: UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION,
    sourceRepository: UPSTREAM_PROMPTS_REPOSITORY,
    sourceCommit,
    files,
  };
}

function safeReplaceTextFile(filePath, content) {
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      unlinkSync(filePath);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  writeFileSync(filePath, content, "utf8");
}

function pruneStalePromptFiles(targetDir, expectedNames) {
  const existingEntries = readdirSync(targetDir, { withFileTypes: true });
  for (const entry of existingEntries) {
    if (expectedNames.has(entry.name)) continue;
    const isRemovableMd = (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md");
    if (!isRemovableMd) {
      throw new Error(
        `Refusing to prune unexpected non-prompt entry "${entry.name}" in target directory ${targetDir}`,
      );
    }
  }
  for (const entry of existingEntries) {
    if (!expectedNames.has(entry.name)) {
      unlinkSync(join(targetDir, entry.name));
    }
  }
}

function writeSyncedDirectory(targetDir, lockPayload, snapshotRecords) {
  const rawLock = `${JSON.stringify(lockPayload, null, 2)}\n`;
  const parsedLock = parseUpstreamPromptLock(rawLock);
  const verification = verifyUpstreamPromptSnapshots(parsedLock, snapshotRecords, {
    strictAllFiles: true,
    requiredFiles: listRequiredUpstreamPromptFiles(),
  });
  if (!verification.ok) {
    throw new Error(`Refusing to write invalid prompt snapshot: ${verification.errors.join("; ")}`);
  }

  if (existsSync(targetDir)) {
    const targetStat = assertNotSymlink(targetDir, "target directory");
    if (!targetStat.isDirectory()) {
      throw new Error(`Target path is not a directory: ${targetDir}`);
    }
  } else {
    mkdirSync(targetDir, { recursive: true });
  }
  const expectedNames = new Set([
    UPSTREAM_PROMPT_LOCK_FILENAME,
    ...snapshotRecords.map((record) => record.fileName),
  ]);
  pruneStalePromptFiles(targetDir, expectedNames);
  for (const record of snapshotRecords) {
    safeReplaceTextFile(join(targetDir, record.fileName), record.content);
  }
  safeReplaceTextFile(join(targetDir, UPSTREAM_PROMPT_LOCK_FILENAME), rawLock);
  return parsedLock;
}

function syncPromptSnapshots(targetDir, { sourceCommit, prompts }) {
  const records = prompts.map(({ fileName, sourcePath, content }) => {
    const buffer = Buffer.from(content.replace(/\r\n/gu, "\n"), "utf8");
    if (buffer.byteLength > MAX_UPSTREAM_PROMPT_BYTES) {
      throw new Error(
        `Canonical upstream prompt "${sourcePath}" exceeds ${MAX_UPSTREAM_PROMPT_BYTES}-byte limit`,
      );
    }
    return { ...makeSnapshot(fileName, buffer), sourcePath };
  });
  const lockPayload = buildLockPayload(sourceCommit, records);
  const lock = writeSyncedDirectory(resolve(targetDir), lockPayload, records);
  return { lock, count: records.length };
}

export function syncUpstreamPromptsFromDir({
  sourceDir,
  commit = "",
  targetDir = DEFAULT_UPSTREAM_PROMPTS_DIR,
}) {
  return syncPromptSnapshots(targetDir, readGitPrompts(sourceDir, commit));
}

export async function syncUpstreamPromptsFromRemote({
  commit,
  targetDir = DEFAULT_UPSTREAM_PROMPTS_DIR,
  fetchImpl = fetch,
}) {
  return syncPromptSnapshots(targetDir, await readRemotePrompts(commit, fetchImpl));
}

export function checkUpstreamPrompts({ targetDir = DEFAULT_UPSTREAM_PROMPTS_DIR } = {}) {
  const resolvedTargetDir = resolve(targetDir);
  const errors = [];
  if (!existsSync(resolvedTargetDir)) {
    return {
      ok: false,
      errors: [`Upstream prompts directory does not exist: ${resolvedTargetDir}`],
      lock: null,
    };
  }

  const lockPath = join(resolvedTargetDir, UPSTREAM_PROMPT_LOCK_FILENAME);
  if (!existsSync(lockPath)) {
    return {
      ok: false,
      errors: [`Missing lockfile: ${lockPath}`],
      lock: null,
    };
  }

  let lock;
  try {
    assertNotSymlink(lockPath, UPSTREAM_PROMPT_LOCK_FILENAME);
    lock = parseUpstreamPromptLock(readFileSync(lockPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      lock: null,
    };
  }

  const entries = readdirSync(resolvedTargetDir, { withFileTypes: true }).sort((left, right) =>
    compareCodeUnits(left.name, right.name),
  );
  const snapshots = [];
  for (const entry of entries) {
    if (entry.name === UPSTREAM_PROMPT_LOCK_FILENAME && entry.isFile()) continue;
    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      errors.push(`Unexpected non-prompt entry in upstream prompts directory: ${entry.name}`);
      continue;
    }
    const rawBuffer = readFileSync(join(resolvedTargetDir, entry.name));
    snapshots.push(makeSnapshot(entry.name, rawBuffer));
  }

  const verification = verifyUpstreamPromptSnapshots(lock, snapshots, {
    strictAllFiles: true,
    requiredFiles: listRequiredUpstreamPromptFiles(),
  });
  errors.push(...verification.errors);
  return { ok: errors.length === 0, errors, lock };
}

export function parseSyncCliArgs(argv) {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      check: { type: "boolean", default: false },
      "source-dir": { type: "string", default: "" },
      commit: { type: "string", default: "" },
      "target-dir": { type: "string", default: DEFAULT_UPSTREAM_PROMPTS_DIR },
    },
  });
  return {
    check: values.check,
    sourceDir: values["source-dir"],
    commit: values.commit,
    targetDir: resolve(values["target-dir"]),
  };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const opts = parseSyncCliArgs(argv);
  if (opts.check) {
    if (opts.sourceDir || opts.commit) {
      throw new Error("--check cannot be combined with --source-dir or --commit");
    }
    const result = checkUpstreamPrompts({ targetDir: opts.targetDir });
    if (!result.ok) {
      for (const err of result.errors) {
        process.stderr.write(`upstream-prompts: ${err}\n`);
      }
      return 1;
    }
    const fileCount = Object.keys(result.lock.files).length;
    process.stdout.write(
      `upstream-prompts: ${fileCount} snapshot(s) match local ${UPSTREAM_PROMPT_LOCK_FILENAME} (pinned to ${result.lock.sourceRepository}@${result.lock.sourceCommit.slice(0, SHORT_COMMIT_LENGTH)}; upstream provenance not fetched offline).\n`,
    );
    return 0;
  }

  if (opts.sourceDir) {
    const result = syncUpstreamPromptsFromDir({
      sourceDir: opts.sourceDir,
      commit: opts.commit,
      targetDir: opts.targetDir,
    });
    process.stdout.write(
      `upstream-prompts: synced ${result.count} snapshot(s) from ${opts.sourceDir} at ${result.lock.sourceCommit.slice(0, SHORT_COMMIT_LENGTH)}.\n`,
    );
    return 0;
  }

  if (opts.commit) {
    const result = await syncUpstreamPromptsFromRemote({
      commit: opts.commit,
      targetDir: opts.targetDir,
      fetchImpl: deps.fetchImpl,
    });
    process.stdout.write(
      `upstream-prompts: synced ${result.count} snapshot(s) from ${result.lock.sourceRepository}@${result.lock.sourceCommit.slice(0, SHORT_COMMIT_LENGTH)}.\n`,
    );
    return 0;
  }

  throw new Error("Specify one of --check, --source-dir <path>, or --commit <40-hex-sha>.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(
        `upstream-prompts: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 2;
    });
}
