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
  for (const art of batch) {
    const createdMs = Date.parse(art?.created_at || "");
    if (Number.isFinite(createdMs) && createdMs < windowStartMs) {
      reachedOlder = true;
      continue;
    }
    const runId = String(art?.workflow_run?.id ?? "");
    if (!eligibleRunIds.has(runId) || !isEligibleOtelArtifact(art)) continue;
    const list = byRun.get(runId) ?? [];
    list.push(art);
    byRun.set(runId, list);
  }
  return reachedOlder;
}

function selectWholeRunsUnderCap(orderedRunIds, artifactsByRun) {
  const selected = [];
  let capHit = false;
  let expiredOrMissingRuns = 0;
  for (const runId of orderedRunIds) {
    const runArtifacts = artifactsByRun.get(runId);
    if (!runArtifacts || runArtifacts.length === 0) {
      expiredOrMissingRuns += 1;
      continue;
    }
    if (runArtifacts.length > MAX_ARTIFACTS_PER_RUN) {
      capHit = true;
      continue;
    }
    if (selected.length > 0 && selected.length + runArtifacts.length > MAX_OTEL_ARTIFACTS) {
      capHit = true;
      break;
    }
    for (const artifact of runArtifacts) {
      selected.push({ runId, artifact });
    }
  }
  return { targets: selected, capHit, expiredOrMissingRuns };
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
      const reachedOlder = collectPageArtifactsByRun(
        batch,
        eligibleRunIds,
        windowStartMs,
        artifactsByRun,
      );
      if (reachedOlder || batch.length < PAGE_SIZE) break;
      if (page === MAX_ARTIFACT_PAGES) pageCapHit = true;
    }
  } catch (err) {
    core?.info?.(
      `Could not list repo artifacts for OTel telemetry enrichment: ${err?.message || err}`,
    );
  }
  const { targets, capHit, expiredOrMissingRuns } = selectWholeRunsUnderCap(
    orderedRunIds,
    artifactsByRun,
  );
  return { targets, capHit: capHit || pageCapHit, expiredOrMissingRuns };
}

async function listMatchingArtifactsViaRuns({ github, context, core, eligibleRuns }) {
  const reversed = [...eligibleRuns].reverse();
  const boundedRuns = reversed.slice(0, MAX_OTEL_RUNS);
  const targets = [];
  let capHit = reversed.length > MAX_OTEL_RUNS;
  let expiredOrMissingRuns = 0;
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
      if (targets.length > 0 && targets.length + eligible.length > MAX_OTEL_ARTIFACTS) {
        capHit = true;
        break;
      }
      for (const artifact of eligible) {
        targets.push({ runId: String(run.id), artifact });
      }
    } catch (err) {
      core?.info?.(`Could not list artifacts for run ${run.id}: ${err?.message || err}`);
    }
  }
  return { targets, capHit, expiredOrMissingRuns };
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
    downloadedArtifacts: 0,
    capHit: false,
  };
  if (eligibleRuns.length === 0 || typeof github?.rest?.actions?.downloadArtifact !== "function") {
    return { byRunId, stats };
  }
  const hasRepoList = typeof github?.rest?.actions?.listArtifactsForRepo === "function";
  const hasRunList = typeof github?.rest?.actions?.listWorkflowRunArtifacts === "function";
  if (!hasRepoList && !hasRunList) return { byRunId, stats };

  const { targets, capHit, expiredOrMissingRuns } = hasRepoList
    ? await listMatchingArtifactsViaRepo({ github, context, core, eligibleRuns, windowStartMs })
    : await listMatchingArtifactsViaRuns({ github, context, core, eligibleRuns });
  stats.capHit = capHit;
  stats.expiredOrMissingRuns = expiredOrMissingRuns;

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
      stats.downloadedArtifacts += 1;
    } catch (err) {
      core?.info?.(`Could not download OTel artifact ${artifact.name}: ${err?.message || err}`);
    }
  }
  stats.enrichedRuns = byRunId.size;
  core?.info?.(
    `OTel enrichment covered ${stats.enrichedRuns}/${stats.eligibleRuns} eligible AI run(s) (${stats.downloadedArtifacts} artifact(s), expiredOrMissing=${stats.expiredOrMissingRuns}, capHit=${stats.capHit}).`,
  );
  return { byRunId, stats };
}
