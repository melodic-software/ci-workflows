import zlib from "node:zlib";

import { withBoundedRetry } from "./automation-work-queue.mjs";

const PAGE_SIZE = 100;
const MAX_ARTIFACT_PAGES = 5;
const MAX_OTEL_RUNS = 50;
const MAX_OTEL_ARTIFACTS = 75;
const MAX_ARTIFACT_ZIP_BYTES = 5 * 1024 * 1024;
const MAX_OTEL_ENTRY_BYTES = 256 * 1024;
const MAX_ZIP_ENTRIES = 32;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LOCAL_SIG = 0x04034b50;
const OTEL_ARTIFACT_PREFIX = "automation-otel-";

export const AI_WORKFLOW_STAGE_PATTERN =
  /(?:review|unblock|implement|triage|explore|research|simplify|tidy|architecture|mutation|ad-hoc|eval|agent)/iu;

const COST_ATTR_KEYS = new Set(["automation.cost_usd", "gen_ai.usage.cost_usd"]);
const CACHE_READ_ATTR_KEYS = new Set([
  "gen_ai.usage.cache_read_input_tokens",
  "gen_ai.usage.cache_read.input_tokens",
]);

function toBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (typeof raw === "string") return Buffer.from(raw, "utf8");
  return null;
}

function readNonNegNumber(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

function readNonNegInt(value) {
  return Math.trunc(readNonNegNumber(value));
}

function findZipEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === ZIP_EOCD_SIG) return offset;
  }
  return -1;
}

function inflateZipEntry(buf, localOffset, method, compressedSize) {
  if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== ZIP_LOCAL_SIG) {
    return null;
  }
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataEnd > buf.length) return null;
  const payload = buf.subarray(dataStart, dataEnd);
  if (method === 0) return payload.toString("utf8");
  if (method === 8) {
    return zlib.inflateRawSync(payload, { maxOutputLength: MAX_OTEL_ENTRY_BYTES }).toString("utf8");
  }
  return null;
}

function readCentralDirEntry(buf, cursor, eocdOffset) {
  if (buf.readUInt32LE(cursor) !== ZIP_CD_SIG) return null;
  const nameLen = buf.readUInt16LE(cursor + 28);
  const extraLen = buf.readUInt16LE(cursor + 30);
  const commentLen = buf.readUInt16LE(cursor + 32);
  const nameStart = cursor + 46;
  const nameEnd = nameStart + nameLen;
  if (nameEnd > eocdOffset) return null;
  return {
    nextCursor: nameEnd + extraLen + commentLen,
    name: buf.subarray(nameStart, nameEnd).toString("utf8"),
    method: buf.readUInt16LE(cursor + 10),
    compressedSize: buf.readUInt32LE(cursor + 20),
    uncompressedSize: buf.readUInt32LE(cursor + 24),
    localOffset: buf.readUInt32LE(cursor + 42),
  };
}

function tryReadJsonlEntry(buf, header) {
  if (
    header.name.endsWith("/") ||
    !header.name.endsWith(".jsonl") ||
    header.uncompressedSize > MAX_OTEL_ENTRY_BYTES
  ) {
    return null;
  }
  try {
    const text = inflateZipEntry(buf, header.localOffset, header.method, header.compressedSize);
    return text === null ? null : { name: header.name, text };
  } catch {
    return null;
  }
}

export function extractZipJsonlEntries(raw) {
  const buf = toBuffer(raw);
  if (!buf || buf.length === 0 || buf.length > MAX_ARTIFACT_ZIP_BYTES) return [];
  const eocdOffset = buf.length >= 22 ? findZipEocdOffset(buf) : -1;
  if (eocdOffset < 0) {
    return [{ name: "raw.jsonl", text: buf.subarray(0, MAX_OTEL_ENTRY_BYTES).toString("utf8") }];
  }
  const totalEntries = Math.min(buf.readUInt16LE(eocdOffset + 10), MAX_ZIP_ENTRIES);
  let cursor = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  for (let idx = 0; idx < totalEntries && cursor + 46 <= eocdOffset; idx += 1) {
    const header = readCentralDirEntry(buf, cursor, eocdOffset);
    if (header === null) break;
    cursor = header.nextCursor;
    const entry = tryReadJsonlEntry(buf, header);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

function parseJsonlObjects(text) {
  const records = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed);
      }
    } catch {}
  }
  return records;
}

function emptyUsage() {
  return { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
}

function addUsage(target, delta) {
  target.costUsd += readNonNegNumber(delta.costUsd);
  target.inputTokens += readNonNegInt(delta.inputTokens);
  target.outputTokens += readNonNegInt(delta.outputTokens);
  target.cacheReadTokens += readNonNegInt(delta.cacheReadTokens);
}

function readOtlpAttrValue(raw) {
  if (!raw || typeof raw !== "object") return 0;
  if (raw.doubleValue !== undefined) return readNonNegNumber(raw.doubleValue);
  if (raw.intValue !== undefined) return readNonNegNumber(raw.intValue);
  return 0;
}

function applySpanAttribute(usage, attr) {
  const key = attr?.key;
  const val = readOtlpAttrValue(attr?.value);
  if (COST_ATTR_KEYS.has(key)) {
    usage.costUsd += val;
  } else if (key === "gen_ai.usage.input_tokens") {
    usage.inputTokens += Math.trunc(val);
  } else if (key === "gen_ai.usage.output_tokens") {
    usage.outputTokens += Math.trunc(val);
  } else if (CACHE_READ_ATTR_KEYS.has(key)) {
    usage.cacheReadTokens += Math.trunc(val);
  }
}

function listSpansFromRecord(record) {
  const resourceSpans = Array.isArray(record.resourceSpans) ? record.resourceSpans : [];
  return resourceSpans.flatMap((rs) =>
    (Array.isArray(rs?.scopeSpans) ? rs.scopeSpans : []).flatMap((ss) =>
      Array.isArray(ss?.spans) ? ss.spans : [],
    ),
  );
}

function extractSpanUsage(record) {
  const usage = emptyUsage();
  let found = false;
  for (const span of listSpansFromRecord(record)) {
    const attrs = Array.isArray(span?.attributes) ? span.attributes : [];
    if (attrs.length === 0) continue;
    found = true;
    for (const attr of attrs) {
      applySpanAttribute(usage, attr);
    }
  }
  return found ? usage : null;
}

function extractLifecycleUsage(records) {
  const totals = emptyUsage();
  const seenEventIds = new Set();
  let found = false;
  for (const rec of records) {
    if (
      rec.schemaVersion !== 1 ||
      !rec.dispatchMetadata ||
      typeof rec.dispatchMetadata !== "object"
    ) {
      continue;
    }
    const eventId = typeof rec.eventId === "string" ? rec.eventId : "";
    if (eventId && seenEventIds.has(eventId)) continue;
    if (eventId) seenEventIds.add(eventId);
    found = true;
    const meta = rec.dispatchMetadata;
    const usage = meta.usage && typeof meta.usage === "object" ? meta.usage : {};
    addUsage(totals, {
      costUsd: meta.costUsd,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
    });
  }
  return found ? totals : null;
}

export function extractUsageFromOtelArchive(raw) {
  const entries = extractZipJsonlEntries(raw);
  if (entries.length === 0) return emptyUsage();
  const lifecycleEntries = entries.filter((e) =>
    /(?:^|\/)lifecycle-event\.v1\.jsonl$/u.test(e.name),
  );
  const preferredEntries = lifecycleEntries.length > 0 ? lifecycleEntries : entries;
  const preferredRecords = preferredEntries.flatMap((e) => parseJsonlObjects(e.text));
  const lifecycleUsage = extractLifecycleUsage(preferredRecords);
  if (lifecycleUsage !== null) return lifecycleUsage;

  const spanTotals = emptyUsage();
  for (const rec of preferredRecords) {
    const spanUsage = extractSpanUsage(rec);
    if (spanUsage !== null) addUsage(spanTotals, spanUsage);
  }
  return spanTotals;
}

function isEligibleOtelArtifact(artifact) {
  if (!artifact || artifact.expired || !artifact.id) return false;
  if (
    typeof artifact.size_in_bytes === "number" &&
    artifact.size_in_bytes > MAX_ARTIFACT_ZIP_BYTES
  ) {
    return false;
  }
  return String(artifact.name || "").startsWith(OTEL_ARTIFACT_PREFIX);
}

function collectMatchingPageArtifacts(batch, eligibleRunIds, windowStartMs, matched) {
  let reachedOlder = false;
  for (const art of batch) {
    const createdMs = Date.parse(art?.created_at || "");
    if (Number.isFinite(createdMs) && createdMs < windowStartMs) {
      reachedOlder = true;
      continue;
    }
    const runId = String(art?.workflow_run?.id ?? "");
    if (eligibleRunIds.has(runId) && isEligibleOtelArtifact(art)) {
      matched.push({ runId, artifact: art });
      if (matched.length >= MAX_OTEL_ARTIFACTS) break;
    }
  }
  return reachedOlder;
}

async function listMatchingArtifactsViaRepo({
  github,
  context,
  core,
  eligibleRunIds,
  windowStartMs,
}) {
  const matched = [];
  try {
    for (
      let page = 1;
      page <= MAX_ARTIFACT_PAGES && matched.length < MAX_OTEL_ARTIFACTS;
      page += 1
    ) {
      const res = await withBoundedRetry(() =>
        github.rest.actions.listArtifactsForRepo({
          ...context.repo,
          per_page: PAGE_SIZE,
          page,
        }),
      );
      const batch = res?.data?.artifacts || [];
      const reachedOlder = collectMatchingPageArtifacts(
        batch,
        eligibleRunIds,
        windowStartMs,
        matched,
      );
      if (reachedOlder || batch.length < PAGE_SIZE) break;
    }
  } catch (err) {
    core?.info?.(
      `Could not list repo artifacts for OTel telemetry enrichment: ${err?.message || err}`,
    );
  }
  return matched;
}

async function listMatchingArtifactsViaRuns({ github, context, core, eligibleRuns }) {
  const matched = [];
  const boundedRuns = [...eligibleRuns].reverse().slice(0, MAX_OTEL_RUNS);
  for (const run of boundedRuns) {
    if (matched.length >= MAX_OTEL_ARTIFACTS) break;
    try {
      const res = await withBoundedRetry(() =>
        github.rest.actions.listWorkflowRunArtifacts({
          ...context.repo,
          run_id: run.id,
          per_page: PAGE_SIZE,
        }),
      );
      const batch = res?.data?.artifacts || [];
      for (const art of batch) {
        if (!isEligibleOtelArtifact(art)) continue;
        matched.push({ runId: String(run.id), artifact: art });
        if (matched.length >= MAX_OTEL_ARTIFACTS) break;
      }
    } catch (err) {
      core?.info?.(`Could not list artifacts for run ${run.id}: ${err?.message || err}`);
    }
  }
  return matched;
}

export async function collectOtelMetricsByRunId({
  github,
  context,
  core,
  eligibleRuns,
  windowStartMs,
}) {
  const byRunId = new Map();
  if (eligibleRuns.length === 0 || typeof github?.rest?.actions?.downloadArtifact !== "function") {
    return byRunId;
  }
  const hasRepoList = typeof github?.rest?.actions?.listArtifactsForRepo === "function";
  const hasRunList = typeof github?.rest?.actions?.listWorkflowRunArtifacts === "function";
  if (!hasRepoList && !hasRunList) return byRunId;

  const eligibleRunIds = new Set(eligibleRuns.map((run) => String(run.id)));
  const targets = hasRepoList
    ? await listMatchingArtifactsViaRepo({ github, context, core, eligibleRunIds, windowStartMs })
    : await listMatchingArtifactsViaRuns({ github, context, core, eligibleRuns });

  for (const { runId, artifact } of targets) {
    try {
      const dl = await withBoundedRetry(() =>
        github.rest.actions.downloadArtifact({
          ...context.repo,
          artifact_id: artifact.id,
          archive_format: "zip",
        }),
      );
      const usage = extractUsageFromOtelArchive(dl?.data);
      const existing = byRunId.get(runId) ?? emptyUsage();
      addUsage(existing, usage);
      existing.costUsd = Number(existing.costUsd.toFixed(6));
      byRunId.set(runId, existing);
    } catch (err) {
      core?.info?.(`Could not download OTel artifact ${artifact.name}: ${err?.message || err}`);
    }
  }
  return byRunId;
}
