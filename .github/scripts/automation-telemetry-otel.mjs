import { withBoundedRetry } from "./automation-work-queue.mjs";
import { extractZipJsonlEntries, MAX_ARTIFACT_ZIP_BYTES } from "./automation-zip-jsonl.mjs";

export { extractZipJsonlEntries };

const PAGE_SIZE = 100;
const MAX_ARTIFACT_PAGES = 5;
const MAX_OTEL_RUNS = 50;
const MAX_OTEL_ARTIFACTS = 75;
const MAX_ARTIFACTS_PER_RUN = 64;
const OTEL_ARTIFACT_PREFIX = "automation-otel-";
const NON_LLM_OTEL_ARTIFACT_PREFIXES = ["automation-otel-review-", "automation-otel-telemetry-"];

export const AI_WORKFLOW_STAGE_PATTERN =
  /(?:review|unblock|implement|triage|explore|research|simplify|tidy|architecture|mutation|ad-hoc|eval|agent)/iu;

const COST_ATTR_KEYS = new Set(["automation.cost_usd", "gen_ai.usage.cost_usd"]);
const CACHE_READ_ATTR_KEYS = new Set([
  "gen_ai.usage.cache_read_input_tokens",
  "gen_ai.usage.cache_read.input_tokens",
]);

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

function extractUsageFromOtelArchive(raw) {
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

function isSameRepoArtifact(artifact) {
  const runMeta = artifact?.workflow_run;
  if (
    runMeta?.repository_id != null &&
    runMeta?.head_repository_id != null &&
    runMeta.repository_id !== runMeta.head_repository_id
  ) {
    return false;
  }
  return true;
}

function isEligibleOtelArtifact(artifact) {
  if (!artifact || artifact.expired || !artifact.id || !isSameRepoArtifact(artifact)) {
    return false;
  }
  if (
    typeof artifact.size_in_bytes === "number" &&
    artifact.size_in_bytes > MAX_ARTIFACT_ZIP_BYTES
  ) {
    return false;
  }
  const name = String(artifact.name || "");
  if (!name.startsWith(OTEL_ARTIFACT_PREFIX)) return false;
  return !NON_LLM_OTEL_ARTIFACT_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function collectPageArtifactsByRun(batch, eligibleRunIds, windowStartMs, byRun) {
  let reachedOlder = false;
  let lastRunId = "";
  for (const art of batch) {
    const runId = String(art?.workflow_run?.id ?? "");
    if (runId !== "") lastRunId = runId;
    const createdMs = Date.parse(art?.created_at || "");
    if (Number.isFinite(createdMs) && createdMs < windowStartMs) {
      reachedOlder = true;
      continue;
    }
    if (!eligibleRunIds.has(runId) || !isEligibleOtelArtifact(art)) continue;
    const list = byRun.get(runId) ?? [];
    list.push(art);
    byRun.set(runId, list);
  }
  return { reachedOlder, lastRunId };
}

function selectWholeRunsUnderCap(orderedRunIds, artifactsByRun, listingTruncated) {
  const selectedRuns = [];
  let selectedArtifacts = 0;
  let capHit = false;
  let expiredOrMissingRuns = 0;
  let unlistedRuns = 0;
  for (const runId of orderedRunIds) {
    const runArtifacts = artifactsByRun.get(runId);
    if (!runArtifacts || runArtifacts.length === 0) {
      if (listingTruncated) {
        unlistedRuns += 1;
      } else {
        expiredOrMissingRuns += 1;
      }
      continue;
    }
    if (runArtifacts.length > MAX_ARTIFACTS_PER_RUN) {
      capHit = true;
      continue;
    }
    if (selectedArtifacts > 0 && selectedArtifacts + runArtifacts.length > MAX_OTEL_ARTIFACTS) {
      capHit = true;
      break;
    }
    selectedRuns.push({ runId, artifacts: runArtifacts });
    selectedArtifacts += runArtifacts.length;
  }
  return { selectedRuns, capHit, expiredOrMissingRuns, unlistedRuns };
}

async function listMatchingArtifactsViaRepo({
  github,
  context,
  core,
  eligibleRuns,
  windowStartMs,
}) {
  const orderedRunIds = [...eligibleRuns].reverse().map((run) => String(run.id));
  const eligibleRunIds = new Set(orderedRunIds);
  const artifactsByRun = new Map();
  let pageCapHit = false;
  let listingError = false;
  let lastListedRunId = "";
  try {
    for (let page = 1; page <= MAX_ARTIFACT_PAGES; page += 1) {
      const res = await withBoundedRetry(() =>
        github.rest.actions.listArtifactsForRepo({
          ...context.repo,
          per_page: PAGE_SIZE,
          page,
        }),
      );
      const batch = res?.data?.artifacts || [];
      const pageResult = collectPageArtifactsByRun(
        batch,
        eligibleRunIds,
        windowStartMs,
        artifactsByRun,
      );
      if (pageResult.lastRunId !== "") lastListedRunId = pageResult.lastRunId;
      if (pageResult.reachedOlder || batch.length < PAGE_SIZE) break;
      if (page === MAX_ARTIFACT_PAGES) pageCapHit = true;
    }
  } catch (err) {
    listingError = true;
    core?.info?.(
      `Could not list repo artifacts for OTel telemetry enrichment: ${err?.message || err}`,
    );
  }
  const listingTruncated = pageCapHit || listingError;
  if (listingTruncated && lastListedRunId !== "") {
    artifactsByRun.delete(lastListedRunId);
  }
  const selection = selectWholeRunsUnderCap(orderedRunIds, artifactsByRun, listingTruncated);
  return {
    selectedRuns: selection.selectedRuns,
    capHit: selection.capHit || pageCapHit,
    listingError,
    expiredOrMissingRuns: selection.expiredOrMissingRuns,
    unlistedRuns: selection.unlistedRuns,
  };
}

async function listMatchingArtifactsViaRuns({ github, context, core, eligibleRuns }) {
  const reversed = [...eligibleRuns].reverse();
  const boundedRuns = reversed.slice(0, MAX_OTEL_RUNS);
  const selectedRuns = [];
  let selectedArtifacts = 0;
  let capHit = reversed.length > MAX_OTEL_RUNS;
  let listingError = false;
  let expiredOrMissingRuns = 0;
  let unlistedRuns = Math.max(0, reversed.length - MAX_OTEL_RUNS);
  for (const run of boundedRuns) {
    try {
      const res = await withBoundedRetry(() =>
        github.rest.actions.listWorkflowRunArtifacts({
          ...context.repo,
          run_id: run.id,
          per_page: PAGE_SIZE,
        }),
      );
      const eligible = (res?.data?.artifacts || []).filter(isEligibleOtelArtifact);
      if (eligible.length === 0) {
        expiredOrMissingRuns += 1;
        continue;
      }
      if (eligible.length > MAX_ARTIFACTS_PER_RUN) {
        capHit = true;
        continue;
      }
      if (selectedArtifacts > 0 && selectedArtifacts + eligible.length > MAX_OTEL_ARTIFACTS) {
        capHit = true;
        break;
      }
      selectedRuns.push({ runId: String(run.id), artifacts: eligible });
      selectedArtifacts += eligible.length;
    } catch (err) {
      listingError = true;
      unlistedRuns += 1;
      core?.info?.(`Could not list artifacts for run ${run.id}: ${err?.message || err}`);
    }
  }
  return { selectedRuns, capHit, listingError, expiredOrMissingRuns, unlistedRuns };
}

async function downloadRunArtifacts({ github, context, core, artifacts }) {
  const usage = emptyUsage();
  let downloaded = 0;
  for (const artifact of artifacts) {
    try {
      const dl = await withBoundedRetry(() =>
        github.rest.actions.downloadArtifact({
          ...context.repo,
          artifact_id: artifact.id,
          archive_format: "zip",
        }),
      );
      addUsage(usage, extractUsageFromOtelArchive(dl?.data));
      downloaded += 1;
    } catch (err) {
      core?.info?.(`Could not download OTel artifact ${artifact.name}: ${err?.message || err}`);
      return { ok: false, usage: null, downloaded };
    }
  }
  usage.costUsd = Number(usage.costUsd.toFixed(6));
  return { ok: true, usage, downloaded };
}

export async function collectOtelMetricsByRunId({
  github,
  context,
  core,
  eligibleRuns,
  windowStartMs,
}) {
  const byRunId = new Map();
  const stats = {
    eligibleRuns: eligibleRuns.length,
    enrichedRuns: 0,
    expiredOrMissingRuns: 0,
    unlistedRuns: 0,
    partialOrFailedRuns: 0,
    listingError: false,
    downloadedArtifacts: 0,
    capHit: false,
  };
  if (eligibleRuns.length === 0 || typeof github?.rest?.actions?.downloadArtifact !== "function") {
    return { byRunId, stats };
  }
  const hasRepoList = typeof github?.rest?.actions?.listArtifactsForRepo === "function";
  const hasRunList = typeof github?.rest?.actions?.listWorkflowRunArtifacts === "function";
  if (!hasRepoList && !hasRunList) return { byRunId, stats };

  const listed = hasRepoList
    ? await listMatchingArtifactsViaRepo({ github, context, core, eligibleRuns, windowStartMs })
    : await listMatchingArtifactsViaRuns({ github, context, core, eligibleRuns });
  stats.capHit = listed.capHit;
  stats.listingError = listed.listingError;
  stats.expiredOrMissingRuns = listed.expiredOrMissingRuns;
  stats.unlistedRuns = listed.unlistedRuns;

  for (const { runId, artifacts } of listed.selectedRuns) {
    const result = await downloadRunArtifacts({ github, context, core, artifacts });
    stats.downloadedArtifacts += result.downloaded;
    if (result.ok && result.usage !== null) {
      byRunId.set(runId, result.usage);
    } else {
      stats.partialOrFailedRuns += 1;
    }
  }
  stats.enrichedRuns = byRunId.size;
  core?.info?.(
    `OTel enrichment covered ${stats.enrichedRuns}/${stats.eligibleRuns} eligible AI run(s) (${stats.downloadedArtifacts} artifact(s), expiredOrMissing=${stats.expiredOrMissingRuns}, unlisted=${stats.unlistedRuns}, partialOrFailed=${stats.partialOrFailedRuns}, capHit=${stats.capHit}, listingError=${stats.listingError}).`,
  );
  return { byRunId, stats };
}
