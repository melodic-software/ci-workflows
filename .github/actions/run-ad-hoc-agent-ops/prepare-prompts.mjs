import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CAPABILITY_INSTRUCTIONS_CONTEXT_PATH,
  CAPABILITY_INSTRUCTIONS_FILENAME,
  getCapabilityUpstreamPromptFiles,
  parseUpstreamPromptLock,
  renderCapabilityInstructions,
  UPSTREAM_PROMPT_LOCK_FILENAME,
} from "#automation-core/capabilities/ad-hoc";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_UPSTREAM_PROMPTS_DIR = path.resolve(
  HERE,
  "..",
  "..",
  "..",
  "packages",
  "automation-core",
  "prompts",
  "upstream",
);

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function assertRegularFile(filePath, label) {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing non-regular file for ${label}: ${filePath}`);
  }
}

function readSnapshotRecord(upstreamDir, fileName) {
  const filePath = path.join(upstreamDir, fileName);
  if (!existsSync(filePath)) {
    throw new Error(`Missing staged upstream prompt file "${fileName}" in ${upstreamDir}`);
  }
  assertRegularFile(filePath, fileName);
  const rawBuffer = readFileSync(filePath);
  return {
    fileName,
    content: rawBuffer.toString("utf8"),
    sha256: sha256Hex(rawBuffer),
    bytes: rawBuffer.byteLength,
  };
}

export function prepareCapabilityInstructions({
  capability,
  mode,
  upstreamDir = DEFAULT_UPSTREAM_PROMPTS_DIR,
}) {
  const requiredFiles = getCapabilityUpstreamPromptFiles(capability);
  if (requiredFiles.length === 0) return null;

  const lockPath = path.join(upstreamDir, UPSTREAM_PROMPT_LOCK_FILENAME);
  if (!existsSync(lockPath)) {
    throw new Error(
      `Missing upstream prompt lockfile "${UPSTREAM_PROMPT_LOCK_FILENAME}" in ${upstreamDir}`,
    );
  }
  assertRegularFile(lockPath, UPSTREAM_PROMPT_LOCK_FILENAME);
  const lock = parseUpstreamPromptLock(readFileSync(lockPath, "utf8"));
  const snapshots = requiredFiles.map((fileName) => readSnapshotRecord(upstreamDir, fileName));
  const content = renderCapabilityInstructions({
    capability,
    mode,
    lock,
    snapshots,
  });
  if (content === null) return null;

  return {
    fileName: CAPABILITY_INSTRUCTIONS_FILENAME,
    contextPath: CAPABILITY_INSTRUCTIONS_CONTEXT_PATH,
    content,
    sourceCommit: lock.sourceCommit,
  };
}
