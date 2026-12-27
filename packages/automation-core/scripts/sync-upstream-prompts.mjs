#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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

import {
  listRequiredUpstreamPromptFiles,
  MAX_UPSTREAM_PROMPT_BYTES,
  parseUpstreamPromptLock,
  UPSTREAM_PROMPT_CATALOG,
  UPSTREAM_PROMPT_LOCK_FILENAME,
  UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION,
  UPSTREAM_PROMPTS_REPOSITORY,
  verifyUpstreamPromptSnapshots,
} from "../src/capabilities/ad-hoc/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_UPSTREAM_PROMPTS_DIR = resolve(HERE, "..", "prompts", "upstream");

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/u;
const RAW_GITHUB_BASE_URL = "https://raw.githubusercontent.com";
const ALLOWED_REMOTE_CONTENT_TYPES = new Set(["text/plain", "text/markdown"]);

function compareCodeUnits(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function normalizePromptText(rawText) {
  return rawText.replace(/\r\n/gu, "\n");
}

function validateCommitSha(commit, flagName) {
  if (!COMMIT_SHA_RE.test(commit)) {
    throw new Error(
      `${flagName} must be a 40-character lowercase hex SHA (got ${JSON.stringify(commit)})`,
    );
  }
  return commit;
}

function assertNotSymlink(filePath, label) {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink for ${label}: ${filePath}`);
  }
  return stat;
}

function assertAllowedRemoteContentType(response, url) {
  const rawType = (response?.headers?.get?.("content-type") ?? "").trim();
  if (rawType === "") return;
  const mimeType = rawType.split(";")[0].trim().toLowerCase();
  if (!ALLOWED_REMOTE_CONTENT_TYPES.has(mimeType)) {
    throw new Error(`Upstream prompt ${url} returned disallowed Content-Type "${rawType}"`);
  }
}

async function readBoundedResponseText(response, url) {
  if (!response.body) {
    const text = await response.text();
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_UPSTREAM_PROMPT_BYTES) {
      throw new Error(
        `Upstream prompt ${url} exceeds ${MAX_UPSTREAM_PROMPT_BYTES}-byte limit (${bytes} bytes)`,
      );
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      if (total > MAX_UPSTREAM_PROMPT_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`Upstream prompt ${url} exceeds ${MAX_UPSTREAM_PROMPT_BYTES}-byte limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

function resolveCommitFromSourceDir(sourceDir, explicitCommit) {
  if (explicitCommit) {
    const validated = validateCommitSha(explicitCommit, "--commit");
    const resolved = execFileSync(
      "git",
      ["-C", sourceDir, "rev-parse", "--verify", `${validated}^{commit}`],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
    if (resolved !== validated) {
      throw new Error(`Commit ${validated} did not resolve cleanly in ${sourceDir}`);
    }
    return validated;
  }
  const sha = execFileSync("git", ["-C", sourceDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return validateCommitSha(sha, "git rev-parse HEAD");
}

function readCommittedPromptFromGit(sourceDir, sourceCommit, sourcePath) {
  const treeLine = execFileSync(
    "git",
    ["-C", sourceDir, "ls-tree", sourceCommit, "--", sourcePath],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
  if (!treeLine) {
    throw new Error(
      `Missing canonical upstream prompt "${sourcePath}" at commit ${sourceCommit} in ${sourceDir}`,
    );
  }
  const [mode = "", objectType = ""] = treeLine.split(/\s+/u);
  if (mode === "120000") {
    throw new Error(`Refusing symlink for source prompt "${sourcePath}" at commit ${sourceCommit}`);
  }
  if (objectType !== "blob" || (mode !== "100644" && mode !== "100755")) {
    throw new Error(
      `Canonical upstream prompt "${sourcePath}" at commit ${sourceCommit} is not a regular blob (got ${mode} ${objectType})`,
    );
  }
  const rawBuffer = execFileSync(
    "git",
    ["-C", sourceDir, "show", `${sourceCommit}:${sourcePath}`],
    {
      maxBuffer: MAX_UPSTREAM_PROMPT_BYTES * 2,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return normalizePromptText(rawBuffer.toString("utf8"));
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

export function syncUpstreamPromptsFromDir({
  sourceDir,
  commit = "",
  targetDir = DEFAULT_UPSTREAM_PROMPTS_DIR,
}) {
  const resolvedSourceDir = resolve(sourceDir);
  if (!existsSync(resolvedSourceDir)) {
    throw new Error(`Source directory does not exist: ${resolvedSourceDir}`);
  }
  const sourceCommit = resolveCommitFromSourceDir(resolvedSourceDir, commit);
  const records = UPSTREAM_PROMPT_CATALOG.map((entry) => {
    const content = readCommittedPromptFromGit(resolvedSourceDir, sourceCommit, entry.sourcePath);
    const buf = Buffer.from(content, "utf8");
    if (buf.byteLength > MAX_UPSTREAM_PROMPT_BYTES) {
      throw new Error(
        `Canonical upstream prompt "${entry.sourcePath}" exceeds ${MAX_UPSTREAM_PROMPT_BYTES}-byte limit`,
      );
    }
    return {
      fileName: entry.fileName,
      sourcePath: entry.sourcePath,
      content,
      sha256: sha256Hex(buf),
      bytes: buf.byteLength,
    };
  });
  const lockPayload = buildLockPayload(sourceCommit, records);
  const lock = writeSyncedDirectory(resolve(targetDir), lockPayload, records);
  return { lock, count: records.length };
}

export async function syncUpstreamPromptsFromRemote({
  commit,
  targetDir = DEFAULT_UPSTREAM_PROMPTS_DIR,
  fetchImpl = fetch,
}) {
  const sourceCommit = validateCommitSha(commit, "--commit");
  const records = [];
  for (const entry of UPSTREAM_PROMPT_CATALOG) {
    const url = `${RAW_GITHUB_BASE_URL}/${UPSTREAM_PROMPTS_REPOSITORY}/${sourceCommit}/${entry.sourcePath}`;
    const response = await fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        accept: "text/plain, text/markdown",
        "user-agent": "melodic-ci-workflows-sync-upstream-prompts",
      },
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${url} (HTTP ${response.status})`);
    }
    assertAllowedRemoteContentType(response, url);
    const content = normalizePromptText(await readBoundedResponseText(response, url));
    const buf = Buffer.from(content, "utf8");
    records.push({
      fileName: entry.fileName,
      sourcePath: entry.sourcePath,
      content,
      sha256: sha256Hex(buf),
      bytes: buf.byteLength,
    });
  }
  const lockPayload = buildLockPayload(sourceCommit, records);
  const lock = writeSyncedDirectory(resolve(targetDir), lockPayload, records);
  return { lock, count: records.length };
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
    const content = rawBuffer.toString("utf8");
    snapshots.push({
      fileName: entry.name,
      content,
      sha256: sha256Hex(rawBuffer),
      bytes: rawBuffer.byteLength,
    });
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
      `upstream-prompts: ${fileCount} snapshot(s) match local ${UPSTREAM_PROMPT_LOCK_FILENAME} (pinned to ${result.lock.sourceRepository}@${result.lock.sourceCommit.slice(0, 12)}; upstream provenance not fetched offline).\n`,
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
      `upstream-prompts: synced ${result.count} snapshot(s) from ${opts.sourceDir} at ${result.lock.sourceCommit.slice(0, 12)}.\n`,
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
      `upstream-prompts: synced ${result.count} snapshot(s) from ${result.lock.sourceRepository}@${result.lock.sourceCommit.slice(0, 12)}.\n`,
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
