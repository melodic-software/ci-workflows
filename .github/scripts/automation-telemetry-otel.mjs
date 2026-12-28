import {
  addUsage,
  emptyUsage,
  extractUsageFromOtelArchive,
} from "./automation-telemetry-usage.mjs";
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
