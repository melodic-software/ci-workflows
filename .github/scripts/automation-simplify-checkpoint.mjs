import zlib from "node:zlib";

const SIMPLIFY_CHECKPOINT_ARTIFACT_NAME = "automation-simplify-checkpoint";
const CHECKPOINT_STATUSES = new Set(["clean", "max-turns", "failed", "opened"]);
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const STRICT_ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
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

function isParsedJson(raw) {
  return (
    raw &&
    typeof raw === "object" &&
    !Buffer.isBuffer(raw) &&
    !(raw instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(raw)
  );
}

function findEndOfDirectory(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) return i;
  }
  return -1;
}

function* readDirectory(buf, end) {
  const count = buf.readUInt16LE(end + 10);
  let pos = buf.readUInt32LE(end + 16);
  for (let idx = 0; idx < count && pos + 46 <= buf.length; idx += 1) {
    if (buf.readUInt32LE(pos) !== ZIP_CD_SIG) return;
    const nameEnd = pos + 46 + buf.readUInt16LE(pos + 28);
    yield {
      name: buf.subarray(pos + 46, nameEnd).toString("utf8"),
      method: buf.readUInt16LE(pos + 10),
      compressedSize: buf.readUInt32LE(pos + 20),
      uncompressedSize: buf.readUInt32LE(pos + 24),
      localOffset: buf.readUInt32LE(pos + 42),
    };
    pos = nameEnd + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
  }
}

function chooseEntry(buf, end) {
  let first = null;
  for (const entry of readDirectory(buf, end)) {
    if (entry.name.endsWith(".json")) return entry;
    if (!entry.name.endsWith("/")) first ??= entry;
  }
  return first;
}

function readEntry(buf, { method, compressedSize, uncompressedSize, localOffset }) {
  if (
    compressedSize > MAX_CHECKPOINT_BYTES ||
    uncompressedSize > MAX_CHECKPOINT_BYTES ||
    localOffset + 30 > buf.length ||
    buf.readUInt32LE(localOffset) !== ZIP_LOCAL_SIG
  ) {
    return null;
  }
  const dataStart =
    localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
  const dataEnd = dataStart + compressedSize;
  if (dataEnd > buf.length) return null;
  const slice = buf.subarray(dataStart, dataEnd);
  if (method === 0) return slice;
  return method === 8
    ? zlib.inflateRawSync(slice, { maxOutputLength: MAX_CHECKPOINT_BYTES })
    : null;
}

function extractFirstJsonFromZip(raw) {
  if (isParsedJson(raw)) return raw;
  const buf = toBuffer(raw);
  if (!buf || buf.length === 0) return null;
  if (buf[0] === 0x7b) return JSON.parse(buf.toString("utf8"));
  const end = findEndOfDirectory(buf);
  const target = end < 0 ? null : chooseEntry(buf, end);
  const decoded = target && readEntry(buf, target);
  return decoded ? JSON.parse(decoded.toString("utf8")) : null;
}

function isTrustedCheckpointArtifact(artifact, baseBranch, artifactName) {
  if (!artifact || artifact.expired || artifact.name !== artifactName) {
    return false;
  }
  const run = artifact.workflow_run;
  if (!run || typeof run !== "object") return false;
  const repoId = run.repository_id;
  if (!Number.isSafeInteger(repoId) || repoId <= 0) return false;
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
        .filter((a) => isTrustedCheckpointArtifact(a, baseBranch, artifactName))
        .sort((a, b) => {
          const timeDiff =
            (Date.parse(b.created_at || "") || 0) - (Date.parse(a.created_at || "") || 0);
          if (timeDiff !== 0) return timeDiff;
          return Number(b.id || 0) - Number(a.id || 0);
        })[0];
      if (artifacts.length < ARTIFACTS_PER_PAGE) break;
      if (!latest && page === ARTIFACTS_MAX_PAGES) {
        core?.info?.(`No trusted ${artifactName} artifact in the first ${page} pages`);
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
    core?.info?.(`Could not read ${artifactName} artifact: ${err?.message || err}`);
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

function readCommit(item) {
  const { message, committer, author } = item?.commit ?? {};
  return {
    sha: String(item?.sha || "").trim(),
    title: (message || "").split("\n")[0] || "",
    date: committer?.date || author?.date || "",
  };
}

function readLastRunTime({ sha, title, date }, checkpoint) {
  if (/^chore\(simplify\):/u.test(title)) return date;
  const isCheckpoint =
    checkpoint?.status === "clean" && sha !== "" && sha.toLowerCase() === checkpoint.headSha;
  return isCheckpoint ? checkpoint.recordedAt || "" : null;
}

function addPendingCommit(result, { sha, title, date }) {
  result.oldestPendingTimestampIso = date || result.oldestPendingTimestampIso;
  result.totalPendingCount += 1;
  if (result.contextCommits.length < MAX_SIMPLIFY_CONTEXT_COMMITS) {
    result.contextCommits.push({ sha, title });
  }
}

export async function collectPendingBatchCommits({
  github,
  repo,
  baseBranch,
  checkpoint,
  withRetry,
}) {
  const result = {
    headSha: "",
    contextCommits: [],
    totalPendingCount: 0,
    lastTimestampIso: "",
    oldestPendingTimestampIso: "",
  };
  for (let page = 1; page <= COMMIT_LIST_MAX_PAGES; page += 1) {
    const res = await withRetry(() =>
      github.rest.repos.listCommits({
        ...repo,
        sha: baseBranch,
        per_page: COMMIT_LIST_PER_PAGE,
        page,
      }),
    );
    const batch = (res?.data || []).map(readCommit);
    if (page === 1) result.headSha = batch[0]?.sha ?? "";
    for (const commit of batch) {
      const lastRunTime = readLastRunTime(commit, checkpoint);
      if (lastRunTime !== null) return { ...result, lastTimestampIso: lastRunTime };
      addPendingCommit(result, commit);
    }
    if (batch.length < COMMIT_LIST_PER_PAGE) break;
  }
  return result;
}
