import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { resolveWorkflowOptions } from "#actions/resolve-workflow-options/resolve.ts";
import { resolvePartitionFallback } from "#actions/run-automation-core/commands/provider-fallback.ts";
import { appendGithubOutputRaw, formatGithubOutputEntry } from "#automation-core/runtime";

export const HANDOFF_FAILURE_CLASSES = new Set([
  "rate-limit",
  "limit-stop",
  "credit-stop",
  "auth",
  "api-keys-disabled",
]);

export const VALID_FALLBACK_REASONS = new Set([
  "credit-stop",
  "auth",
  "no-key",
  "limit-stop",
  "api-keys-disabled",
]);

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function parseAttempt(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
    return value;
  }
  if (typeof value === "string" && /^[1-9]\d*$/u.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return null;
}

function failureClassOf(record) {
  if (typeof record.failureClass === "string") {
    return record.failureClass.trim();
  }
  return typeof record.class === "string" ? record.class.trim() : "";
}

export function isHandoffRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return false;
  }
  if (typeof record.handoff === "boolean") {
    return record.handoff;
  }
  if (record.outcome === "success") {
    return false;
  }
  return HANDOFF_FAILURE_CLASSES.has(failureClassOf(record));
}

export function resolveFallbackReason(record) {
  if (!record || typeof record !== "object") return "";
  const explicit = typeof record.handoffReason === "string" ? record.handoffReason.trim() : "";
  if (VALID_FALLBACK_REASONS.has(explicit)) return explicit;
  const failureClass = failureClassOf(record);
  if (failureClass === "rate-limit") return "limit-stop";
  return HANDOFF_FAILURE_CLASSES.has(failureClass) ? failureClass : "";
}

function isTelemetryJsonlFile(entry) {
  return entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "rollup.jsonl";
}

function listSortedDirectoryEntries(dirPath) {
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function collectChildJsonlFiles(dirPath, artifactName) {
  return listSortedDirectoryEntries(dirPath)
    .filter(isTelemetryJsonlFile)
    .map((child) => ({
      filePath: path.join(dirPath, child.name),
      artifactName,
    }));
}

function collectJsonlFiles(otelDir) {
  if (!otelDir || !fs.existsSync(otelDir)) {
    return [];
  }
  const results = [];
  for (const entry of listSortedDirectoryEntries(otelDir)) {
    const full = path.join(otelDir, entry.name);
    if (isTelemetryJsonlFile(entry)) {
      results.push({
        filePath: full,
        artifactName: entry.name.replace(/\.jsonl$/u, ""),
      });
    } else if (entry.isDirectory()) {
      results.push(...collectChildJsonlFiles(full, entry.name));
    }
  }
  return results;
}

function parseJsonObjectLine(line) {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isCanonicalLifecycleRecord(record) {
  return (
    record.schemaVersion === 1 &&
    typeof record.eventType === "string" &&
    typeof record.stage === "string"
  );
}

function isOutcomeTelemetryRecord(record, isCanonical) {
  return (
    isCanonical ||
    record.kind === "lifecycle-event" ||
    record.kind === "lane-outcome" ||
    (record.v === 1 && typeof record.stage === "string")
  );
}

function extractRawLegId(record, meta) {
  if (typeof record.legId === "string" && record.legId.trim()) {
    return record.legId.trim();
  }
  if (typeof meta.legId === "string" && meta.legId.trim()) {
    return meta.legId.trim();
  }
  return "";
}

function resolveRecordPartitionId(rawLegId, meta, legRe, artifactPartitionId) {
  if (rawLegId) {
    const legMatch = legRe.exec(rawLegId);
    return legMatch ? legMatch[1] : null;
  }
  if (typeof meta.partitionId === "string" && meta.partitionId.trim()) {
    return meta.partitionId.trim();
  }
  return artifactPartitionId;
}

function normalizeTelemetryRecord(record, meta, isCanonical, rawLegId) {
  if (!isCanonical) {
    return record;
  }
  return {
    ...meta,
    ...record,
    legId: rawLegId,
    outcome: meta.outcome ?? (record.status === "completed" ? "success" : "failure"),
    handoff: meta.handoff ?? record.status === "handed-off",
    failureClass: meta.failureClass ?? record.failureClass ?? null,
    runAttempt: record.runRef?.attempt ?? meta.runAttempt ?? record.runAttempt,
    recordedAt: record.recordedAt || record.timestamp || "",
  };
}

function isNewerTelemetryEntry(candidate, existing) {
  if (!existing) {
    return true;
  }
  if (candidate.attempt !== existing.attempt) {
    return candidate.attempt > existing.attempt;
  }
  return candidate.recordedAt >= existing.recordedAt;
}

function ingestTelemetryLine(byPartition, line, context) {
  const record = parseJsonObjectLine(line);
  if (!record) {
    return;
  }

  const isCanonical = isCanonicalLifecycleRecord(record);
  if (!isOutcomeTelemetryRecord(record, isCanonical)) {
    return;
  }

  const recordStage = record.stage || record.lane;
  if (context.stage && typeof recordStage === "string" && recordStage !== context.stage) {
    return;
  }

  const meta =
    record.dispatchMetadata && typeof record.dispatchMetadata === "object"
      ? record.dispatchMetadata
      : {};
  const rawLegId = extractRawLegId(record, meta);
  const partitionId = resolveRecordPartitionId(
    rawLegId,
    meta,
    context.legRe,
    context.artifactPartitionId,
  );
  if (!partitionId) {
    return;
  }

  const normalizedRecord = normalizeTelemetryRecord(record, meta, isCanonical, rawLegId);
  const attempt = parseAttempt(normalizedRecord.runAttempt) ?? context.artifactAttempt ?? 1;
  if (attempt > context.maxAttempt) {
    return;
  }

  const recordedAt =
    typeof normalizedRecord.recordedAt === "string" ? normalizedRecord.recordedAt : "";
  const candidate = { attempt, recordedAt, record: normalizedRecord };
  if (isNewerTelemetryEntry(candidate, byPartition.get(partitionId))) {
    byPartition.set(partitionId, candidate);
  }
}

export function readPartitionTelemetryRecords({ otelDir, stage, priorLeg, maxAttempt }) {
  const byPartition = new Map();
  const legRe = new RegExp(`^p(.+?)-${escapeRegExp(priorLeg)}$`, "u");
  const artifactRe = new RegExp(
    `^automation-otel-${escapeRegExp(stage)}-[ps](.+?)-${escapeRegExp(priorLeg)}-(\\d+)$`,
    "u",
  );

  for (const { filePath, artifactName } of collectJsonlFiles(otelDir)) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const artifactMatch = artifactRe.exec(artifactName);
    const context = {
      stage,
      maxAttempt,
      legRe,
      artifactPartitionId: artifactMatch ? artifactMatch[1] : null,
      artifactAttempt: artifactMatch ? parseAttempt(artifactMatch[2]) : null,
    };

    for (const line of raw.split(/\r?\n/u)) {
      ingestTelemetryLine(byPartition, line, context);
    }
  }
  return byPartition;
}

function hasCompletedStructuredOutput(files, { stage, partitionId, priorLeg, maxAttempt }) {
  const re = new RegExp(
    `^automation-structured-output-${escapeRegExp(stage)}-[ps]${escapeRegExp(partitionId)}-${escapeRegExp(priorLeg)}-(\\d+)\\.json$`,
    "u",
  );
  return files.some((fileName) => {
    const match = re.exec(fileName);
    return match !== null && Number(match[1]) <= maxAttempt;
  });
}

function parseStageFlags(raw) {
  const entries = {};
  for (const part of String(raw ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    entries[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return entries;
}

function collectPendingMultiPartitions({
  candidatePartitions,
  outputFiles,
  telemetryByPartition,
  stage,
  priorLeg,
  priorResult,
  priorHandoff,
  maxAttempt,
}) {
  const pending = [];
  let fallbackReason = "";

  for (const item of candidatePartitions) {
    const partitionId = String(item.id);
    if (hasCompletedStructuredOutput(outputFiles, { stage, partitionId, priorLeg, maxAttempt })) {
      continue;
    }

    if (candidatePartitions.length === 1 && priorResult === "success" && priorHandoff === "true") {
      pending.push(item);
      continue;
    }

    const entry = telemetryByPartition.get(partitionId);
    if (entry && isHandoffRecord(entry.record)) {
      pending.push(item);
      fallbackReason ||= resolveFallbackReason(entry.record);
    }
  }

  return { pending, fallbackReason };
}

function buildPartitionPlan(candidatePartitions, pending, fallback, reason = "") {
  const run = pending.length > 0;
  return {
    run,
    pending,
    pendingMatrix: {
      partition: run ? pending : candidatePartitions.slice(0, 1),
    },
    fallbackReason: run ? reason : "",
    fallback: run ? fallback : undefined,
  };
}

function resolvePriorFallbackReason(priorHandoffReason) {
  const trimmed = String(priorHandoffReason || "").trim();
  return VALID_FALLBACK_REASONS.has(trimmed) ? trimmed : "limit-stop";
}

function isPrimaryKeyMissing(hasPrimaryKey, flags) {
  return String(hasPrimaryKey).trim().toLowerCase() === "false" || flags.primary === "false";
}

function shouldFallbackSinglePartition(priorResult, priorHandoff, priorFailureClass) {
  return (
    priorHandoff === "true" || (priorResult === "failure" && priorFailureClass !== "max-turns")
  );
}

export function selectPendingPartitionsPlan({
  stage,
  stageFlags = "",
  effectiveProvider = "",
  optionsJson = "",
  env = {},
  priorLeg,
  priorResult,
  priorHandoff = "",
  priorHandoffReason = "",
  priorFailureClass = "",
  hasPrimaryKey = "true",
  partitionMatrixJson = '{"partition":[]}',
  outputsDir = "",
  otelDir = "",
  runAttempt = "1",
}) {
  const parsed = JSON.parse(partitionMatrixJson || '{"partition":[]}');
  const candidatePartitions = Array.isArray(parsed.partition) ? parsed.partition : [];
  const maxAttempt = parseAttempt(runAttempt) ?? 1;
  const priorReason = resolvePriorFallbackReason(priorHandoffReason);
  const flags = parseStageFlags(stageFlags);

  const fallback = resolvePartitionFallback({
    stage,
    primary: effectiveProvider.trim() || flags.provider,
    metered: flags.metered === "true",
    options: resolveWorkflowOptions({ optionsJson }),
    env,
  });
  const plan = (pending, reason) =>
    buildPartitionPlan(candidatePartitions, pending, fallback, reason);
  if (!fallback) return plan([]);

  if (priorResult === "skipped" && isPrimaryKeyMissing(hasPrimaryKey, flags)) {
    return plan([...candidatePartitions], "no-key");
  }

  if (flags.partitions === "1") {
    const pending = shouldFallbackSinglePartition(priorResult, priorHandoff, priorFailureClass)
      ? [...candidatePartitions]
      : [];
    return plan(pending, priorReason);
  }

  if (priorResult !== "success" && priorResult !== "failure") {
    return plan([]);
  }

  const outputFiles = outputsDir && fs.existsSync(outputsDir) ? fs.readdirSync(outputsDir) : [];
  const telemetryByPartition = readPartitionTelemetryRecords({
    otelDir,
    stage,
    priorLeg,
    maxAttempt,
  });

  const { pending, fallbackReason } = collectPendingMultiPartitions({
    candidatePartitions,
    outputFiles,
    telemetryByPartition,
    stage,
    priorLeg,
    priorResult,
    priorHandoff,
    maxAttempt,
  });

  return plan(pending, fallbackReason || priorReason);
}

function buildSelectPendingInput(env) {
  return {
    stage: env.STAGE || env.LANE || "",
    stageFlags: env.STAGE_FLAGS || "",
    effectiveProvider: env.EFFECTIVE_PROVIDER || "",
    optionsJson: env.STAGE_OPTIONS_JSON,
    env,
    priorLeg: env.PRIOR_LEG || "",
    priorResult: env.PRIOR_RESULT || "",
    priorHandoff: env.PRIOR_HANDOFF || "",
    priorHandoffReason: env.PRIOR_HANDOFF_REASON || "",
    priorFailureClass: env.PRIOR_FAILURE_CLASS || "",
    hasPrimaryKey: env.HAS_PRIMARY_KEY ?? "true",
    partitionMatrixJson: env.PARTITION_MATRIX || '{"partition":[]}',
    outputsDir: env.OUT_DIR || "",
    otelDir: env.OTEL_DIR || "",
    runAttempt: env.RUN_ATTEMPT || "1",
  };
}

export function selectPendingPartitions({ core, env = process.env }) {
  const plan = selectPendingPartitionsPlan(buildSelectPendingInput(env));
  core.setOutput("run", String(plan.run));
  core.setOutput("pending-matrix", JSON.stringify(plan.pendingMatrix));
  core.setOutput("fallback-reason", plan.fallbackReason);
  core.setOutput("fallback-provider", plan.fallback?.provider ?? "");
  core.setOutput("fallback-credential-kind", plan.fallback?.credentialKind ?? "");
  core.setOutput("fallback-model", plan.fallback?.model ?? "");
  core.setOutput("fallback-tool-profile", plan.fallback?.toolProfile ?? "");
  return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const outputPath = process.env.GITHUB_OUTPUT || "";
  const core = {
    setOutput(name, value) {
      appendGithubOutputRaw(formatGithubOutputEntry(name, String(value)), outputPath);
    },
  };
  selectPendingPartitions({ core, env: process.env });
}
