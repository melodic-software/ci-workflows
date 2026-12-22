import fs from "node:fs";
import process from "node:process";
import zlib from "node:zlib";
import {
  isPrivateRepoWithoutReadToken,
  withBoundedRetry,
} from "./automation-work-queue.mjs";

const MAX_RUN_PAGES = 5;
const MAX_PR_PAGES = 5;
const MAX_ARTIFACT_PAGES = 3;
const MAX_OTEL_ARTIFACTS = 25;
const MAX_OTEL_ENTRY_BYTES = 256 * 1024;
const PAGE_SIZE = 100;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LOCAL_SIG = 0x04034b50;
const OTEL_ARTIFACT_PREFIX = "automation-otel-";

const REVERT_OR_HOTFIX_TITLE_PATTERN = /^(?:revert|hotfix)\b/iu;
const FIXUP_TITLE_PATTERN = /^(?:fixup!|squash!)\s/iu;
const REGRESSION_LABEL_PATTERN = /^(?:hotfix|revert|regression|incident)$/iu;
const UNBLOCK_STAGE_PATTERN = /(?:^|[-_])unblock(?:[-_]|$)/iu;

function toStageId(run) {
  const pathStr = String(run?.path || "");
  const stem =
    pathStr
      .split("/")
      .pop()
      ?.replace(/\.ya?ml$/iu, "") || "";
  return (
    stem ||
    String(run?.name || "workflow")
      .toLowerCase()
      .replace(/\s+/gu, "-")
  );
}

function toSampleStatus(conclusion) {
  const normalized = String(conclusion || "")
    .trim()
    .toLowerCase();
  if (normalized === "success") return "pass";
  if (normalized === "skipped" || normalized === "neutral") return "skip";
  if (normalized === "action_required") return "hold";
  return "fail";
}

function durationBetweenMs(startIso, endIso) {
  const start = Date.parse(startIso || "");
  const end = Date.parse(endIso || "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return end - start;
}

async function fetchClosedPullsInWindow({ github, context, windowStartMs }) {
  if (typeof github?.rest?.pulls?.list !== "function") return [];
  const mergedPulls = [];
  for (let page = 1; page <= MAX_PR_PAGES; page += 1) {
    const res = await withBoundedRetry(() =>
      github.rest.pulls.list({
        ...context.repo,
        state: "closed",
        sort: "updated",
        direction: "desc",
        per_page: PAGE_SIZE,
        page,
      }),
    );
    const prs = res?.data || [];
    let reachedOlder = false;
    for (const pr of prs) {
      const updatedMs = Date.parse(pr?.updated_at || "");
      if (Number.isFinite(updatedMs) && updatedMs < windowStartMs) {
        reachedOlder = true;
        continue;
      }
      if (!pr?.merged_at) continue;
      const mergedMs = Date.parse(pr.merged_at);
      if (!Number.isFinite(mergedMs) || mergedMs < windowStartMs) continue;
      mergedPulls.push({ pr, mergedMs });
    }
    if (reachedOlder || prs.length < PAGE_SIZE) break;
  }
  return mergedPulls.sort((a, b) => a.mergedMs - b.mergedMs);
}

async function fetchCompletedRunsInWindow({
  github,
  context,
  windowStartMs,
  windowStartIso,
}) {
  if (typeof github?.rest?.actions?.listWorkflowRunsForRepo !== "function") {
    return [];
  }
  const completed = [];
  for (let page = 1; page <= MAX_RUN_PAGES; page += 1) {
    const res = await withBoundedRetry(() =>
      github.rest.actions.listWorkflowRunsForRepo({
        ...context.repo,
        per_page: PAGE_SIZE,
        page,
        created: `>=${windowStartIso.slice(0, 10)}`,
      }),
    );
    const runs = res?.data?.workflow_runs || [];
    for (const run of runs) {
      if (!run || String(run.status || "").toLowerCase() !== "completed") {
        continue;
      }
      const updatedMs = Date.parse(run.updated_at || run.created_at || "");
      if (Number.isFinite(updatedMs) && updatedMs < windowStartMs) continue;
      completed.push({
        run,
        sortMs: Number.isFinite(updatedMs) ? updatedMs : 0,
      });
    }
    if (runs.length < PAGE_SIZE) break;
  }
  return completed.sort(
    (a, b) =>
      a.sortMs - b.sortMs || Number(a.run.id || 0) - Number(b.run.id || 0),
  );
}

function buildSingleRunSample({
  run,
  sortMs,
  baseBranches,
  windowEndIso,
  failedDefaultShas,
  openFailureStartByKey,
  lastFailedShaByBranchStage,
}) {
  const stageId = toStageId(run);
  const status = toSampleStatus(run.conclusion);
  const headBranch = String(run.head_branch || "").trim();
  const headSha = String(run.head_sha || "").trim();
  const isDefaultBranch =
    (headBranch !== "" && baseBranches.has(headBranch)) ||
    run.event === "merge_group";
  const unblockAttempt = UNBLOCK_STAGE_PATTERN.test(stageId);
  const runAttempt =
    Number.isInteger(run.run_attempt) && run.run_attempt > 0
      ? run.run_attempt
      : 1;

  let recoveryTimeMs;
  if (isDefaultBranch && sortMs > 0) {
    const recoveryKey = `${stageId}::${headBranch || run.event || "default"}`;
    if (status === "fail" && !openFailureStartByKey.has(recoveryKey)) {
      openFailureStartByKey.set(recoveryKey, sortMs);
    } else if (status === "pass" && openFailureStartByKey.has(recoveryKey)) {
      recoveryTimeMs = Math.max(
        0,
        sortMs - openFailureStartByKey.get(recoveryKey),
      );
      openFailureStartByKey.delete(recoveryKey);
    }
  }
  if (status === "fail" && isDefaultBranch && headSha !== "") {
    failedDefaultShas.add(headSha);
  }

  let fixupCommitCount = !unblockAttempt && runAttempt > 1 ? runAttempt - 1 : 0;
  if (!isDefaultBranch && headBranch !== "" && headSha !== "") {
    const branchKey = `${stageId}::${headBranch}`;
    const priorFailedSha = lastFailedShaByBranchStage.get(branchKey);
    if (priorFailedSha && priorFailedSha !== headSha) {
      fixupCommitCount += 1;
      lastFailedShaByBranchStage.delete(branchKey);
    }
    if (status === "fail") {
      lastFailedShaByBranchStage.set(branchKey, headSha);
    }
  }

  const durationMs = durationBetweenMs(
    run.run_started_at || run.created_at,
    run.updated_at,
  );
  const failureClass =
    String(run.conclusion || "").toLowerCase() === "timed_out"
      ? "timeout"
      : undefined;
  return {
    runId: String(run.id),
    stageId,
    status,
    durationMs,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    ...(unblockAttempt ? { unblockAttempt: true } : {}),
    ...(fixupCommitCount > 0 ? { fixupCommitCount } : {}),
    ...(recoveryTimeMs !== undefined ? { recoveryTimeMs } : {}),
    ...(failureClass ? { failureClass, stopReason: "timeout" } : {}),
    timestampIso: String(run.updated_at || run.created_at || windowEndIso),
  };
}

function buildWorkflowRunSamples({
  completedRuns,
  baseBranches,
  windowEndIso,
}) {
  const samples = [];
  const failedDefaultShas = new Set();
  const openFailureStartByKey = new Map();
  const lastFailedShaByBranchStage = new Map();
  for (const { run, sortMs } of completedRuns) {
    samples.push(
      buildSingleRunSample({
        run,
        sortMs,
        baseBranches,
        windowEndIso,
        failedDefaultShas,
        openFailureStartByKey,
        lastFailedShaByBranchStage,
      }),
    );
  }
  return { samples, failedDefaultShas };
}

function buildMergedPullSamples({ mergedPulls, failedDefaultShas }) {
  const samples = [];
  for (const { pr } of mergedPulls) {
    const title = String(pr.title || "").trim();
    const hasRegressionLabel = (pr.labels || []).some((l) =>
      REGRESSION_LABEL_PATTERN.test(
        String(typeof l === "string" ? l : l?.name || "").trim(),
      ),
    );
    const isRevertOrHotfix =
      REVERT_OR_HOTFIX_TITLE_PATTERN.test(title) || hasRegressionLabel;
    const mergeSha = String(pr.merge_commit_sha || "").trim();
    const changeFailed =
      (mergeSha !== "" && failedDefaultShas.has(mergeSha)) || isRevertOrHotfix;
    const leadTimeMs = durationBetweenMs(pr.created_at, pr.merged_at);
    const fixupCommitCount = FIXUP_TITLE_PATTERN.test(title) ? 1 : 0;
    samples.push({
      runId: `pr-${pr.number}`,
      stageId: "merge-pull-request",
      status: "pass",
      durationMs: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      mergedDeployment: true,
      changeFailed,
      leadTimeMs,
      ...(isRevertOrHotfix ? { recoveryTimeMs: leadTimeMs } : {}),
      ...(fixupCommitCount > 0 ? { fixupCommitCount } : {}),
      timestampIso: String(pr.merged_at),
    });
  }
  return samples;
}

function toBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (typeof raw === "string") return Buffer.from(raw, "utf8");
  return null;
}

function parseLifecycleJsonl(text) {
  const events = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (
        parsed?.schemaVersion === 1 &&
        parsed.dispatchMetadata &&
        typeof parsed.dispatchMetadata === "object"
      ) {
        events.push(parsed);
      }
    } catch {}
  }
  return events;
}

function findZipEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) return i;
  }
  return -1;
}

function findZipLifecycleEntry(buf, eocdOffset) {
  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  let pos = buf.readUInt32LE(eocdOffset + 16);
  let fallback = null;
  for (let idx = 0; idx < cdEntries && pos + 46 <= buf.length; idx += 1) {
    if (buf.readUInt32LE(pos) !== ZIP_CD_SIG) break;
    const entry = {
      method: buf.readUInt16LE(pos + 10),
      compressedSize: buf.readUInt32LE(pos + 20),
      uncompressedSize: buf.readUInt32LE(pos + 24),
      localOffset: buf.readUInt32LE(pos + 42),
    };
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("lifecycle-event.v1.jsonl")) return entry;
    if (!fallback && name.endsWith(".jsonl")) fallback = entry;
  }
  return fallback;
}

function inflateZipEntry(buf, chosen) {
  if (
    !chosen ||
    chosen.compressedSize > MAX_OTEL_ENTRY_BYTES ||
    chosen.uncompressedSize > MAX_OTEL_ENTRY_BYTES ||
    chosen.localOffset + 30 > buf.length ||
    buf.readUInt32LE(chosen.localOffset) !== ZIP_LOCAL_SIG
  ) {
    return null;
  }
  const localNameLen = buf.readUInt16LE(chosen.localOffset + 26);
  const localExtraLen = buf.readUInt16LE(chosen.localOffset + 28);
  const dataStart = chosen.localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + chosen.compressedSize;
  if (dataEnd > buf.length) return null;
  const slice = buf.subarray(dataStart, dataEnd);
  try {
    if (chosen.method === 0) return slice;
    if (chosen.method === 8) {
      return zlib.inflateRawSync(slice, {
        maxOutputLength: MAX_OTEL_ENTRY_BYTES,
      });
    }
    return null;
  } catch {
    return null;
  }
}

export function extractLifecycleEventsFromZip(raw) {
  const buf = toBuffer(raw);
  if (!buf || buf.length === 0) return [];
  if (buf[0] === 0x7b) return parseLifecycleJsonl(buf.toString("utf8"));
  const eocdOffset = findZipEocdOffset(buf);
  if (eocdOffset < 0) return [];
  const decoded = inflateZipEntry(buf, findZipLifecycleEntry(buf, eocdOffset));
  return decoded ? parseLifecycleJsonl(decoded.toString("utf8")) : [];
}

function isEligibleOtelArtifact(art) {
  return (
    Boolean(art) &&
    !art.expired &&
    typeof art.name === "string" &&
    art.name.startsWith(OTEL_ARTIFACT_PREFIX)
  );
}

function collectEligibleArtifactPage(batch, windowStartMs, out) {
  let reachedOlder = false;
  for (const art of batch) {
    const createdMs = Date.parse(art?.created_at || "");
    if (Number.isFinite(createdMs) && createdMs < windowStartMs) {
      reachedOlder = true;
      continue;
    }
    if (isEligibleOtelArtifact(art)) out.push(art);
    if (out.length >= MAX_OTEL_ARTIFACTS) return true;
  }
  return reachedOlder || batch.length < PAGE_SIZE;
}

async function listRecentOtelArtifacts({
  github,
  context,
  core,
  windowStartMs,
}) {
  const artifacts = [];
  let complete = true;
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
      if (collectEligibleArtifactPage(batch, windowStartMs, artifacts)) break;
    }
  } catch (err) {
    complete = false;
    core?.info?.(
      `Could not list OTel artifacts for harness problem aggregation: ${err?.message || err}`,
    );
  }
  return { artifacts, complete };
}

async function fetchLifecycleEventsInWindow({
  github,
  context,
  core,
  windowStartMs,
}) {
  if (
    typeof github?.rest?.actions?.listArtifactsForRepo !== "function" ||
    typeof github?.rest?.actions?.downloadArtifact !== "function"
  ) {
    return { events: [], complete: false };
  }
  const { artifacts, complete: listComplete } = await listRecentOtelArtifacts({
    github,
    context,
    core,
    windowStartMs,
  });
  const events = [];
  let complete = listComplete;
  for (const art of artifacts) {
    if (!art?.id) continue;
    try {
      const dl = await withBoundedRetry(() =>
        github.rest.actions.downloadArtifact({
          ...context.repo,
          artifact_id: art.id,
          archive_format: "zip",
        }),
      );
      events.push(...extractLifecycleEventsFromZip(dl?.data));
    } catch (err) {
      complete = false;
      core?.info?.(
        `Could not download OTel artifact ${art.name}: ${err?.message || err}`,
      );
    }
  }
  return { events, complete };
}

function readFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function resolveLifecycleSampleStatus(outcome, eventStatus) {
  if (outcome === "success") return "pass";
  if (outcome === "skip") return "skip";
  return eventStatus === "completed" ? "pass" : "fail";
}

function extractMetaHarnessProblems(meta) {
  const problems = Array.isArray(meta.harnessProblems)
    ? meta.harnessProblems.filter(
        (item) => typeof item === "string" && item.trim() !== "",
      )
    : [];
  const rawCount =
    typeof meta.harnessProblemsCount === "number" &&
    Number.isFinite(meta.harnessProblemsCount) &&
    meta.harnessProblemsCount >= 0
      ? Math.trunc(meta.harnessProblemsCount)
      : 0;
  return { count: Math.max(rawCount, problems.length), problems };
}

function buildSingleLifecycleSample(ev, windowEndIso) {
  const meta = ev.dispatchMetadata || {};
  const { count, problems } = extractMetaHarnessProblems(meta);
  const failureClass =
    typeof meta.failureClass === "string" ? meta.failureClass.trim() : "";
  const stopReason =
    typeof meta.stopReason === "string" ? meta.stopReason.trim() : "";
  if (count === 0 && failureClass === "" && stopReason === "") {
    return null;
  }
  return {
    runId: String(ev.runRef?.id || meta.runId || "lifecycle"),
    stageId: String(ev.stage || meta.capability || "unknown").trim(),
    status: resolveLifecycleSampleStatus(
      String(meta.outcome || "").trim(),
      ev.status,
    ),
    durationMs: 0,
    costUsd: readFiniteNumber(meta.costUsd),
    inputTokens: readFiniteNumber(meta.usage?.inputTokens),
    outputTokens: readFiniteNumber(meta.usage?.outputTokens),
    cacheReadTokens: readFiniteNumber(meta.usage?.cacheReadTokens),
    ...(failureClass ? { failureClass } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(count > 0 ? { harnessProblemsCount: count } : {}),
    ...(problems.length > 0 ? { harnessProblems: problems } : {}),
    timestampIso: String(ev.timestamp || windowEndIso),
  };
}

function buildLifecycleProblemSamples(events, windowEndIso) {
  return events
    .map((ev) => buildSingleLifecycleSample(ev, windowEndIso))
    .filter((sample) => sample !== null);
}

/** Collect bounded workflow run and merged PR history within `LOOKBACK_DAYS` (zero LLM calls). */
export async function collectTelemetryRuns({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const nowMs = now();
  const parsedDays = Number.parseInt(String(env.LOOKBACK_DAYS || "14"), 10);
  const lookbackDays =
    Number.isInteger(parsedDays) && parsedDays > 0
      ? Math.min(90, parsedDays)
      : 14;
  const windowStartMs = nowMs - lookbackDays * 86_400_000;
  const windowStartIso = new Date(windowStartMs).toISOString();
  const windowEndIso = new Date(nowMs).toISOString();

  const privateBrokerless = await isPrivateRepoWithoutReadToken({
    github,
    context,
    env,
  });
  if (privateBrokerless) {
    core?.info?.(
      "Skipping merged PR collection on private repository because OIDC broker inputs were omitted (workflow permissions omit pull-requests: read).",
    );
  }
  const mergedPulls = privateBrokerless
    ? []
    : await fetchClosedPullsInWindow({
        github,
        context,
        windowStartMs,
      });
  const baseBranches = new Set([
    String(env.DEFAULT_BRANCH || "main").trim() || "main",
  ]);
  for (const { pr } of mergedPulls) {
    const baseRef = String(pr?.base?.ref || "").trim();
    if (baseRef) baseBranches.add(baseRef);
  }
  const completedRuns = await fetchCompletedRunsInWindow({
    github,
    context,
    windowStartMs,
    windowStartIso,
  });
  const { samples: runSamples, failedDefaultShas } = buildWorkflowRunSamples({
    completedRuns,
    baseBranches,
    windowEndIso,
  });
  const prSamples = buildMergedPullSamples({ mergedPulls, failedDefaultShas });
  const { events: lifecycleEvents, complete: lifecycleCollectionComplete } =
    await fetchLifecycleEventsInWindow({
      github,
      context,
      core,
      windowStartMs,
    });
  const lifecycleSamples = buildLifecycleProblemSamples(
    lifecycleEvents,
    windowEndIso,
  );
  const samples = [...runSamples, ...prSamples, ...lifecycleSamples];

  const outputFile = String(env.SUMMARY_OUTPUT_FILE || "").trim();
  const payload = {
    repository: `${context.repo.owner}/${context.repo.repo}`,
    lookbackDays,
    windowStartIso,
    windowEndIso,
    generatedAt: windowEndIso,
    samples,
    ...(outputFile ? { outputFile } : {}),
  };
  if (!env.PAYLOAD_FILE) {
    throw new Error("PAYLOAD_FILE is required.");
  }
  fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(payload), "utf8");
  core?.setOutput?.(
    "artifact-name",
    `telemetry-summary-${env.RUN_ID}-${env.RUN_ATTEMPT}`,
  );
  core?.setOutput?.(
    "harness-problems-collection-complete",
    String(lifecycleCollectionComplete),
  );
}
