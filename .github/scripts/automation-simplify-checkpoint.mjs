import zlib from "node:zlib";

export const SIMPLIFY_CHECKPOINT_ARTIFACT_NAME =
  "automation-simplify-checkpoint";
const CHECKPOINT_ARTIFACT_NAMES = new Set([
  SIMPLIFY_CHECKPOINT_ARTIFACT_NAME,
  "factory-sweep-checkpoint",
]);
const CHECKPOINT_STATUSES = new Set(["clean", "max-turns", "failed", "opened"]);
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const STRICT_ISO_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const MAX_RECORDED_AT_LENGTH = 30;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const MAX_CHECKPOINT_BYTES = 64 * 1024;
const ARTIFACTS_PER_PAGE = 100;
const ARTIFACTS_MAX_PAGES = 10;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LOCAL_SIG = 0x04034b50;

function toBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (typeof raw === "string") return Buffer.from(raw, "utf8");
  return null;
}

export function extractFirstJsonFromZip(raw) {
  if (
    raw &&
    typeof raw === "object" &&
    !Buffer.isBuffer(raw) &&
    !(raw instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(raw)
  ) {
    return raw;
  }
  const buf = toBuffer(raw);
  if (!buf || buf.length === 0) return null;
  if (buf[0] === 0x7b) {
    return JSON.parse(buf.toString("utf8"));
  }
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;
  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  let fallbackEntry = null;
  let chosenEntry = null;
  for (let idx = 0; idx < cdEntries && pos + 46 <= buf.length; idx += 1) {
    if (buf.readUInt32LE(pos) !== ZIP_CD_SIG) break;
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    const entry = { method, compressedSize, uncompressedSize, localOffset };
    if (!fallbackEntry) fallbackEntry = entry;
    if (name.endsWith(".json")) {
      chosenEntry = entry;
      break;
    }
  }
  const target = chosenEntry || fallbackEntry;
  if (
    !target ||
    target.compressedSize > MAX_CHECKPOINT_BYTES ||
    target.uncompressedSize > MAX_CHECKPOINT_BYTES ||
    target.localOffset + 30 > buf.length ||
    buf.readUInt32LE(target.localOffset) !== ZIP_LOCAL_SIG
  ) {
    return null;
  }
  const localNameLen = buf.readUInt16LE(target.localOffset + 26);
  const localExtraLen = buf.readUInt16LE(target.localOffset + 28);
  const dataStart = target.localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + target.compressedSize;
  if (dataEnd > buf.length) return null;
  const slice = buf.subarray(dataStart, dataEnd);
  const decoded =
    target.method === 0
      ? slice
      : target.method === 8
        ? zlib.inflateRawSync(slice, { maxOutputLength: MAX_CHECKPOINT_BYTES })
        : null;
  if (!decoded) return null;
  return JSON.parse(decoded.toString("utf8"));
}

function isTrustedCheckpointArtifact(artifact, baseBranch, acceptedNames) {
  if (!artifact || artifact.expired || !acceptedNames.has(artifact.name)) {
    return false;
  }
  const run = artifact.workflow_run;
  if (!run || typeof run !== "object") return false;
  const repoId = run.repository_id;
  if (
    typeof repoId !== "number" ||
    !Number.isSafeInteger(repoId) ||
    repoId <= 0
  ) {
    return false;
  }
  if (run.head_repository_id !== repoId) return false;
  return String(run.head_branch || "") === baseBranch;
}

export function sanitizeRecordedAt(raw, nowMs) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (
    value === "" ||
    value.length > MAX_RECORDED_AT_LENGTH ||
    !STRICT_ISO_UTC_PATTERN.test(value)
  ) {
    return "";
  }
  const parsedMs = Date.parse(value);
  if (!Number.isFinite(parsedMs) || parsedMs > nowMs + MAX_FUTURE_SKEW_MS) {
    return "";
  }
  if (!new Date(parsedMs).toISOString().startsWith(value.slice(0, 19))) {
    return "";
  }
  return value;
}

export async function readLatestTrustedArtifactJson({
  github,
  context,
  core,
  artifactName,
  acceptedNames = new Set([artifactName]),
  baseBranch = "main",
}) {
  if (
    typeof github?.rest?.actions?.listArtifactsForRepo !== "function" ||
    typeof github?.rest?.actions?.downloadArtifact !== "function"
  ) {
    return null;
  }
  try {
    let latest;
    for (let page = 1; !latest && page <= ARTIFACTS_MAX_PAGES; page += 1) {
      const listRes = await github.rest.actions.listArtifactsForRepo({
        ...context.repo,
        name: artifactName,
        per_page: ARTIFACTS_PER_PAGE,
        page,
      });
      const artifacts = listRes?.data?.artifacts || [];
      latest = artifacts
        .filter((a) =>
          isTrustedCheckpointArtifact(a, baseBranch, acceptedNames),
        )
        .sort((a, b) => {
          const timeDiff =
            (Date.parse(b.created_at || "") || 0) -
            (Date.parse(a.created_at || "") || 0);
          if (timeDiff !== 0) return timeDiff;
          return Number(b.id || 0) - Number(a.id || 0);
        })[0];
      if (artifacts.length < ARTIFACTS_PER_PAGE) break;
      if (!latest && page === ARTIFACTS_MAX_PAGES) {
        core?.info?.(
          `No trusted ${artifactName} artifact in the first ${page} pages`,
        );
      }
    }
    if (!latest?.id) return null;
    const dlRes = await github.rest.actions.downloadArtifact({
      ...context.repo,
      artifact_id: latest.id,
      archive_format: "zip",
    });
    const parsed = extractFirstJsonFromZip(dlRes?.data);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    core?.info?.(
      `Could not read ${artifactName} artifact: ${err?.message || err}`,
    );
    return null;
  }
}

export async function readLatestSimplifyCheckpoint({
  github,
  context,
  core,
  baseBranch = "main",
  now = () => Date.now(),
}) {
  const parsed = await readLatestTrustedArtifactJson({
    github,
    context,
    core,
    artifactName: SIMPLIFY_CHECKPOINT_ARTIFACT_NAME,
    acceptedNames: CHECKPOINT_ARTIFACT_NAMES,
    baseBranch,
  });
  if (!parsed) return null;
  const headSha = String(parsed.headSha || "")
    .trim()
    .toLowerCase();
  const status = String(parsed.status || "")
    .trim()
    .toLowerCase();
  if (!SHA_PATTERN.test(headSha) || !CHECKPOINT_STATUSES.has(status)) {
    return null;
  }
  const recordedAt = sanitizeRecordedAt(parsed.recordedAt, now());
  return { headSha, status, recordedAt };
}

const COMMIT_LIST_PER_PAGE = 100;
const COMMIT_LIST_MAX_PAGES = 5;
const MAX_SIMPLIFY_CONTEXT_COMMITS = 50;

export async function collectPendingBatchCommits({
  github,
  repo,
  baseBranch,
  checkpoint,
  withRetry,
}) {
  const checkpointSha =
    checkpoint?.status === "clean" ? checkpoint.headSha : "";
  let headSha = "";
  let totalPendingCount = 0;
  let lastTimestampIso = "";
  let oldestPendingTimestampIso = "";
  const contextCommits = [];
  let reachedBoundary = false;

  for (let page = 1; page <= COMMIT_LIST_MAX_PAGES; page += 1) {
    const res = await withRetry(() =>
      github.rest.repos.listCommits({
        ...repo,
        sha: baseBranch,
        per_page: COMMIT_LIST_PER_PAGE,
        page,
      }),
    );
    const batch = res?.data || [];
    if (page === 1) {
      headSha = String(batch[0]?.sha || "").trim();
    }
    for (const item of batch) {
      const sha = String(item?.sha || "").trim();
      const title = (item?.commit?.message || "").split("\n")[0] || "";
      if (/^chore\(simplify\):/u.test(title)) {
        lastTimestampIso =
          item.commit?.committer?.date || item.commit?.author?.date || "";
        reachedBoundary = true;
        break;
      }
      if (checkpointSha && sha.toLowerCase() === checkpointSha) {
        if (checkpoint?.recordedAt) {
          lastTimestampIso = checkpoint.recordedAt;
        }
        reachedBoundary = true;
        break;
      }
      const commitDate =
        item?.commit?.committer?.date || item?.commit?.author?.date || "";
      if (commitDate) {
        oldestPendingTimestampIso = commitDate;
      }
      totalPendingCount += 1;
      if (contextCommits.length < MAX_SIMPLIFY_CONTEXT_COMMITS) {
        contextCommits.push({ sha, title });
      }
    }
    if (reachedBoundary || batch.length < COMMIT_LIST_PER_PAGE) break;
  }

  return {
    headSha,
    contextCommits,
    totalPendingCount,
    lastTimestampIso,
    oldestPendingTimestampIso,
  };
}
