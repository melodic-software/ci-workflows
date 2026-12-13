/**
 * Download and fail-closed validate the triage-investigation handoff artifact
 * emitted by a completed work-triage `workflow_run`.
 */

import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

import { resolveTriageInvestigationHandoff } from "#automation-core";

export const DEFAULT_HANDOFF_ARTIFACT_NAME = "automation-triage-handoff";
export const DEFAULT_HANDOFF_FILENAME = "triage-handoff.json";

const MAX_ZIP_BYTES = 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const RUN_ID_RE = /^[1-9][0-9]*$/u;
const REPOSITORY_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;

const EOCD_SIG = 0x06054b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;

function reject(reason) {
  return Object.freeze({
    shouldInvoke: false,
    reason,
    issueNumber: "",
    commandLabel: "",
    traceparent: "",
  });
}

function findEndOfCentralDirectory(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === EOCD_SIG) {
      return offset;
    }
  }
  return -1;
}

function isSafeEntryMatch(entryName, targetFilename) {
  if (entryName.startsWith("/") || entryName.includes("\\")) return false;
  const segments = entryName.split("/");
  if (segments.some((seg) => seg === "..")) return false;
  return path.posix.basename(entryName) === targetFilename;
}

export function extractFileFromZipBuffer(zipBuffer, targetFilename) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 22 || buf.length > MAX_ZIP_BYTES) return null;

  const eocdOffset = findEndOfCentralDirectory(buf);
  if (eocdOffset < 0) return null;

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);
  if (centralOffset + centralSize > eocdOffset) return null;

  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > centralOffset + centralSize) return null;
    if (buf.readUInt32LE(cursor) !== CENTRAL_DIR_SIG) return null;

    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const entryEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > centralOffset + centralSize) return null;
    const entryName = buf
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8");
    cursor = entryEnd;

    if (!isSafeEntryMatch(entryName, targetFilename)) continue;
    if (uncompressedSize > MAX_ENTRY_BYTES || compressedSize > MAX_ZIP_BYTES) {
      return null;
    }
    if (localHeaderOffset + 30 > buf.length) return null;
    if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIG) return null;

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) return null;

    const compressed = buf.subarray(dataStart, dataEnd);
    if (method === 0) return compressed.toString("utf8");
    if (method === 8) {
      return inflateRawSync(compressed, {
        maxOutputLength: MAX_ENTRY_BYTES,
      }).toString("utf8");
    }
    return null;
  }
  return null;
}

async function downloadArtifactZip({
  apiUrl,
  repository,
  artifactId,
  token,
  fetchImpl,
}) {
  const zipUrl = `${apiUrl}/repos/${repository}/actions/artifacts/${artifactId}/zip`;
  const firstRes = await fetchImpl(zipUrl, {
    method: "GET",
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "melodic-software-ci-workflows",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (firstRes.status >= 300 && firstRes.status < 400) {
    const location = firstRes.headers.get("location");
    if (!location) {
      throw new Error(
        `Artifact zip redirect missing location header (${firstRes.status})`,
      );
    }
    const blobRes = await fetchImpl(location, {
      method: "GET",
      headers: { "User-Agent": "melodic-software-ci-workflows" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!blobRes.ok) {
      throw new Error(`Artifact blob download failed (${blobRes.status})`);
    }
    return Buffer.from(await blobRes.arrayBuffer());
  }

  if (!firstRes.ok) {
    throw new Error(`Artifact zip download failed (${firstRes.status})`);
  }
  return Buffer.from(await firstRes.arrayBuffer());
}

export async function resolveHandoffFromRun({
  runId,
  runConclusion,
  repository,
  token,
  artifactName = DEFAULT_HANDOFF_ARTIFACT_NAME,
  targetFilename = DEFAULT_HANDOFF_FILENAME,
  apiUrl = "https://api.github.com",
  fetchImpl = globalThis.fetch,
}) {
  const conclusion = String(runConclusion ?? "")
    .trim()
    .toLowerCase();
  if (conclusion !== "success") {
    return reject("source-run-not-success");
  }
  const cleanRunId = String(runId ?? "").trim();
  if (!RUN_ID_RE.test(cleanRunId)) {
    return reject("invalid-run-id");
  }
  const cleanRepo = String(repository ?? "").trim();
  if (!REPOSITORY_RE.test(cleanRepo)) {
    return reject("invalid-repository");
  }
  const cleanToken = String(token ?? "").trim();
  if (cleanToken === "") {
    return reject("missing-github-token");
  }

  const baseApiUrl = String(apiUrl || "https://api.github.com").replace(
    /\/+$/u,
    "",
  );
  const listUrl = `${baseApiUrl}/repos/${cleanRepo}/actions/runs/${cleanRunId}/artifacts?name=${encodeURIComponent(artifactName)}&per_page=10`;
  const listRes = await fetchImpl(listUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${cleanToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "melodic-software-ci-workflows",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (listRes.status === 404) {
    return reject("handoff-artifact-missing");
  }
  if (!listRes.ok) {
    throw new Error(
      `Failed to list artifacts for run ${cleanRunId} (${listRes.status})`,
    );
  }

  const body = await listRes.json();
  const artifacts = Array.isArray(body?.artifacts) ? body.artifacts : [];
  const match = artifacts.find(
    (entry) =>
      entry &&
      entry.name === artifactName &&
      entry.expired !== true &&
      Number.isSafeInteger(entry.id) &&
      entry.id > 0,
  );
  if (!match) {
    return reject("handoff-artifact-missing");
  }

  const zipBuffer = await downloadArtifactZip({
    apiUrl: baseApiUrl,
    repository: cleanRepo,
    artifactId: match.id,
    token: cleanToken,
    fetchImpl,
  });
  const rawPayload = extractFileFromZipBuffer(zipBuffer, targetFilename);
  if (rawPayload === null) {
    return reject("handoff-file-missing");
  }

  let parsedPayload;
  try {
    parsedPayload = JSON.parse(rawPayload);
  } catch {
    return reject("handoff-invalid-json");
  }

  const resolved = resolveTriageInvestigationHandoff(parsedPayload);
  if (!resolved.ok) {
    return reject(resolved.reason);
  }
  const commandLabel =
    resolved.payload.nextAction === "explore"
      ? "needs-exploration"
      : resolved.payload.nextAction === "research"
        ? "needs-research"
        : "";
  if (!commandLabel) {
    return reject(
      `handoff-non-investigation-action:${resolved.payload.nextAction}`,
    );
  }
  return Object.freeze({
    shouldInvoke: true,
    reason: "handoff-validated",
    issueNumber: String(resolved.payload.workItemRef.id),
    commandLabel,
    traceparent:
      typeof parsedPayload.traceparent === "string"
        ? parsedPayload.traceparent
        : "",
  });
}

function writeGithubOutput(decision) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = [
    `should-invoke=${decision.shouldInvoke ? "true" : "false"}`,
    `issue-number=${decision.issueNumber}`,
    `command-label=${decision.commandLabel}`,
    `traceparent=${decision.traceparent}`,
    `reason=${decision.reason}`,
  ];
  appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

async function main() {
  const decision = await resolveHandoffFromRun({
    runId: process.env.HANDOFF_RUN_ID,
    runConclusion: process.env.HANDOFF_RUN_CONCLUSION,
    repository: process.env.HANDOFF_REPOSITORY,
    token: process.env.HANDOFF_GITHUB_TOKEN,
    artifactName:
      process.env.HANDOFF_ARTIFACT_NAME || DEFAULT_HANDOFF_ARTIFACT_NAME,
    targetFilename:
      process.env.HANDOFF_TARGET_FILENAME || DEFAULT_HANDOFF_FILENAME,
    apiUrl: process.env.HANDOFF_API_URL || "https://api.github.com",
  });
  writeGithubOutput(decision);
  console.log(
    JSON.stringify({
      shouldInvoke: decision.shouldInvoke,
      issueNumber: decision.issueNumber,
      commandLabel: decision.commandLabel,
      reason: decision.reason,
    }),
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main().catch((error) => {
    writeGithubOutput(reject("artifact-fetch-failed"));
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
