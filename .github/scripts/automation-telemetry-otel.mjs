import { withBoundedRetry } from "./automation-work-queue.mjs";
import { extractZipJsonlEntries, MAX_ARTIFACT_ZIP_BYTES } from "./automation-zip-jsonl.mjs";

export { extractZipJsonlEntries };

const PAGE_SIZE = 100;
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
  return {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    harnessProblems: [],
    harnessProblemsCount: 0,
  };
}

function appendUniqueProblems(target, items) {
  if (!Array.isArray(items)) return;
  const seen = new Set(target.harnessProblems);
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed !== "" && !seen.has(trimmed)) {
      seen.add(trimmed);
      target.harnessProblems.push(trimmed);
    }
  }
}

function addUsage(target, delta) {
  target.costUsd += readNonNegNumber(delta.costUsd);
  target.inputTokens += readNonNegInt(delta.inputTokens);
  target.outputTokens += readNonNegInt(delta.outputTokens);
  target.cacheReadTokens += readNonNegInt(delta.cacheReadTokens);
  appendUniqueProblems(target, delta.harnessProblems);
  const deltaCount = Math.max(
    readNonNegInt(delta.harnessProblemsCount),
    Array.isArray(delta.harnessProblems) ? delta.harnessProblems.length : 0,
  );
  target.harnessProblemsCount = Math.max(
    target.harnessProblemsCount,
    deltaCount,
    target.harnessProblems.length,
  );
}

function readOtlpAttrValue(raw) {
  if (!raw || typeof raw !== "object") return 0;
  if (raw.doubleValue !== undefined) return readNonNegNumber(raw.doubleValue);
  if (raw.intValue !== undefined) return readNonNegNumber(raw.intValue);
  return 0;
}

function applySpanAttribute(usage, attr) {
  const key = attr?.key;
  if (key === "automation.harness_problems") {
    const rawStr = typeof attr?.value?.stringValue === "string" ? attr.value.stringValue : "";
    if (rawStr.startsWith("[")) {
      try {
        const parsed = JSON.parse(rawStr);
        appendUniqueProblems(usage, parsed);
      } catch {}
    }
    return;
  }
  const val = readOtlpAttrValue(attr?.value);
  if (COST_ATTR_KEYS.has(key)) {
    usage.costUsd += val;
  } else if (key === "gen_ai.usage.input_tokens") {
    usage.inputTokens += Math.trunc(val);
  } else if (key === "gen_ai.usage.output_tokens") {
    usage.outputTokens += Math.trunc(val);
  } else if (CACHE_READ_ATTR_KEYS.has(key)) {
    usage.cacheReadTokens += Math.trunc(val);
  } else if (key === "automation.harness_problems_count") {
    usage.harnessProblemsCount = Math.max(usage.harnessProblemsCount, Math.trunc(val));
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

function extractLifecycleEventUsage(rec) {
  if (
    rec.schemaVersion !== 1 ||
    !rec.dispatchMetadata ||
    typeof rec.dispatchMetadata !== "object"
  ) {
    return null;
  }
  const meta = rec.dispatchMetadata;
  const usage = meta.usage && typeof meta.usage === "object" ? meta.usage : {};
  return {
    eventId: typeof rec.eventId === "string" ? rec.eventId : "",
    delta: {
      costUsd: meta.costUsd,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      harnessProblems: Array.isArray(meta.harnessProblems) ? meta.harnessProblems : undefined,
      harnessProblemsCount: meta.harnessProblemsCount,
    },
  };
}

function extractLifecycleUsage(records) {
  const totals = emptyUsage();
  const seenEventIds = new Set();
  let found = false;
  for (const rec of records) {
    const parsed = extractLifecycleEventUsage(rec);
    if (parsed === null) continue;
    if (parsed.eventId && seenEventIds.has(parsed.eventId)) continue;
    if (parsed.eventId) seenEventIds.add(parsed.eventId);
    found = true;
    addUsage(totals, parsed.delta);
  }
  return found ? totals : null;
}

function extractUsageFromOtelArchive(raw) {
  const entries = extractZipJsonlEntries(raw);
  if (entries.length === 0) return null;
  const lifecycleEntries = entries.filter((e) =>
    /(?:^|\/)lifecycle-event\.v1\.jsonl$/u.test(e.name),
  );
  const preferredEntries = lifecycleEntries.length > 0 ? lifecycleEntries : entries;
  const preferredRecords = preferredEntries.flatMap((e) => parseJsonlObjects(e.text));
  const lifecycleUsage = extractLifecycleUsage(preferredRecords);
  if (lifecycleUsage !== null) return lifecycleUsage;

  const spanTotals = emptyUsage();
  let parsedAnySpan = false;
  for (const rec of preferredRecords) {
    const spanUsage = extractSpanUsage(rec);
    if (spanUsage !== null) {
      parsedAnySpan = true;
      addUsage(spanTotals, spanUsage);
    }
  }
  return parsedAnySpan ? spanTotals : null;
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

function isMatchingOtelUsageArtifact(artifact) {
  if (!artifact || !isSameRepoArtifact(artifact)) return false;
  const name = String(artifact.name || "");
  if (!name.startsWith(OTEL_ARTIFACT_PREFIX)) return false;
  return !NON_LLM_OTEL_ARTIFACT_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function isAvailableOtelArtifact(artifact) {
  if (artifact.expired || !artifact.id) return false;
  return !(
    typeof artifact.size_in_bytes === "number" && artifact.size_in_bytes > MAX_ARTIFACT_ZIP_BYTES
  );
}

function deduplicateMatchingArtifacts(batch, seenArtifactIds) {
  const unique = [];
  for (const art of batch) {
    if (!isMatchingOtelUsageArtifact(art)) continue;
    if (art.id) {
      const key = String(art.id);
      if (seenArtifactIds.has(key)) continue;
      seenArtifactIds.add(key);
    }
    unique.push(art);
  }
  return unique;
}

function classifyRunArtifacts(matching) {
  if (matching.length === 0 || matching.every((art) => Boolean(art.expired))) {
    return { status: "empty", artifacts: [] };
  }
  if (matching.some((art) => !isAvailableOtelArtifact(art))) {
    return { status: "partial", artifacts: [] };
  }
  if (matching.length > MAX_ARTIFACTS_PER_RUN) {
    return { status: "capped", artifacts: [] };
  }
  return { status: "ok", artifacts: matching };
}

async function listRunEligibleArtifacts({ github, context, core, run, seenArtifactIds }) {
  try {
    const res = await withBoundedRetry(() =>
      github.rest.actions.listWorkflowRunArtifacts({
        ...context.repo,
        run_id: Number(run.id),
        per_page: PAGE_SIZE,
      }),
    );
    const batch = res?.data?.artifacts || [];
    const totalCount =
      typeof res?.data?.total_count === "number" ? res.data.total_count : batch.length;
    if (totalCount > PAGE_SIZE) {
      return { status: "capped", artifacts: [] };
    }
    return classifyRunArtifacts(deduplicateMatchingArtifacts(batch, seenArtifactIds));
  } catch (err) {
    core?.info?.(`Could not list artifacts for run ${run.id}: ${err?.message || err}`);
    return { status: "error", artifacts: [] };
  }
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
      downloaded += 1;
      const parsed = extractUsageFromOtelArchive(dl?.data);
      if (parsed === null) {
        core?.info?.(`Could not parse OTel usage from artifact ${artifact.name}`);
        return { ok: false, usage: null, downloaded };
      }
      addUsage(usage, parsed);
    } catch (err) {
      core?.info?.(`Could not download OTel artifact ${artifact.name}: ${err?.message || err}`);
      return { ok: false, usage: null, downloaded };
    }
  }
  usage.costUsd = Number(usage.costUsd.toFixed(6));
  return { ok: true, usage, downloaded };
}

async function enrichSingleRun({
  github,
  context,
  core,
  run,
  seenArtifactIds,
  remainingBudget,
  byRunId,
  stats,
}) {
  const listed = await listRunEligibleArtifacts({
    github,
    context,
    core,
    run,
    seenArtifactIds,
  });
  if (listed.status === "error") {
    stats.listingError = true;
    stats.capHit = true;
    stats.unlistedRuns += 1;
    return remainingBudget;
  }
  if (listed.status === "empty") {
    stats.expiredOrMissingRuns += 1;
    return remainingBudget;
  }
  if (listed.status === "partial") {
    stats.partialOrFailedRuns += 1;
    return remainingBudget;
  }
  if (listed.status === "capped" || listed.artifacts.length > remainingBudget) {
    stats.capHit = true;
    stats.unlistedRuns += 1;
    return remainingBudget;
  }
  const result = await downloadRunArtifacts({
    github,
    context,
    core,
    artifacts: listed.artifacts,
  });
  stats.downloadedArtifacts += result.downloaded;
  if (result.ok && result.usage !== null) {
    byRunId.set(String(run.id), result.usage);
  } else {
    stats.partialOrFailedRuns += 1;
  }
  return remainingBudget - listed.artifacts.length;
}

export async function collectOtelMetricsByRunId({ github, context, core, eligibleRuns }) {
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
  if (
    eligibleRuns.length === 0 ||
    typeof github?.rest?.actions?.downloadArtifact !== "function" ||
    typeof github?.rest?.actions?.listWorkflowRunArtifacts !== "function"
  ) {
    return { byRunId, stats };
  }

  const reversed = [...eligibleRuns].reverse();
  const boundedRuns = reversed.slice(0, MAX_OTEL_RUNS);
  stats.unlistedRuns = Math.max(0, reversed.length - MAX_OTEL_RUNS);
  stats.capHit = reversed.length > MAX_OTEL_RUNS;
  const seenArtifactIds = new Set();
  let remainingBudget = MAX_OTEL_ARTIFACTS;

  for (let idx = 0; idx < boundedRuns.length; idx += 1) {
    if (remainingBudget <= 0) {
      stats.capHit = true;
      stats.unlistedRuns += boundedRuns.length - idx;
      break;
    }
    remainingBudget = await enrichSingleRun({
      github,
      context,
      core,
      run: boundedRuns[idx],
      seenArtifactIds,
      remainingBudget,
      byRunId,
      stats,
    });
  }
  stats.enrichedRuns = byRunId.size;
  core?.info?.(
    `OTel enrichment covered ${stats.enrichedRuns}/${stats.eligibleRuns} eligible AI run(s) (${stats.downloadedArtifacts} artifact(s), expiredOrMissing=${stats.expiredOrMissingRuns}, unlisted=${stats.unlistedRuns}, partialOrFailed=${stats.partialOrFailedRuns}, capHit=${stats.capHit}, listingError=${stats.listingError}).`,
  );
  return { byRunId, stats };
}
