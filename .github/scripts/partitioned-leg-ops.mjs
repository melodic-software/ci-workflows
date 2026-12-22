import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  appendGithubOutputRaw,
  formatGithubOutputEntry,
} from "#automation-core/runtime";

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
  const failureClass =
    typeof record.failureClass === "string"
      ? record.failureClass.trim()
      : typeof record.class === "string"
        ? record.class.trim()
        : "";
  return HANDOFF_FAILURE_CLASSES.has(failureClass);
}

export function resolveFallbackReason(record) {
  if (!record || typeof record !== "object") return "";
  const explicit =
    typeof record.handoffReason === "string" ? record.handoffReason.trim() : "";
  if (VALID_FALLBACK_REASONS.has(explicit)) return explicit;
  const failureClass =
    typeof record.failureClass === "string"
      ? record.failureClass.trim()
      : typeof record.class === "string"
        ? record.class.trim()
        : "";
  if (failureClass === "credit-stop") return "credit-stop";
  if (failureClass === "auth") return "auth";
  if (failureClass === "rate-limit" || failureClass === "limit-stop") {
    return "limit-stop";
  }
  if (failureClass === "api-keys-disabled") return "api-keys-disabled";
  return "";
}

function collectJsonlFiles(otelDir) {
  if (!otelDir || !fs.existsSync(otelDir)) return [];
  const results = [];
  const entries = fs
    .readdirSync(otelDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(otelDir, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      if (entry.name === "rollup.jsonl") continue;
      results.push({
        filePath: full,
        artifactName: entry.name.replace(/\.jsonl$/u, ""),
      });
    } else if (entry.isDirectory()) {
      const children = fs
        .readdirSync(full, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        if (
          child.isFile() &&
          child.name.endsWith(".jsonl") &&
          child.name !== "rollup.jsonl"
        ) {
          results.push({
            filePath: path.join(full, child.name),
            artifactName: entry.name,
          });
        }
      }
    }
  }
  return results;
}

export function readPartitionTelemetryRecords({
  otelDir,
  stage,
  priorLeg,
  maxAttempt,
}) {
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
    const artifactPartitionId = artifactMatch ? artifactMatch[1] : null;
    const artifactAttempt = artifactMatch
      ? parseAttempt(artifactMatch[2])
      : null;

    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let record;
      try {
        record = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        continue;
      }
      const isCanonical =
        record.schemaVersion === 1 &&
        typeof record.eventType === "string" &&
        typeof record.stage === "string";
      const isOutcome =
        isCanonical ||
        record.kind === "lifecycle-event" ||
        record.kind === "lane-outcome" ||
        (record.v === 1 && typeof record.stage === "string");
      if (!isOutcome) continue;
      const meta =
        record.dispatchMetadata && typeof record.dispatchMetadata === "object"
          ? record.dispatchMetadata
          : {};
      const recordStage = record.stage || record.lane;
      if (stage && typeof recordStage === "string" && recordStage !== stage) {
        continue;
      }

      const rawLegId =
        typeof record.legId === "string" && record.legId.trim()
          ? record.legId.trim()
          : typeof meta.legId === "string" && meta.legId.trim()
            ? meta.legId.trim()
            : "";
      let partitionId = null;
      if (rawLegId) {
        const legMatch = legRe.exec(rawLegId);
        if (!legMatch) continue;
        partitionId = legMatch[1];
      } else if (
        typeof meta.partitionId === "string" &&
        meta.partitionId.trim()
      ) {
        partitionId = meta.partitionId.trim();
      } else if (artifactPartitionId) {
        partitionId = artifactPartitionId;
      }
      if (!partitionId) continue;

      const normalizedRecord = isCanonical
        ? {
            ...meta,
            ...record,
            legId: rawLegId,
            outcome:
              meta.outcome ??
              (record.status === "completed" ? "success" : "failure"),
            handoff: meta.handoff ?? record.status === "handed-off",
            failureClass: meta.failureClass ?? record.failureClass ?? null,
            runAttempt:
              record.runRef?.attempt ?? meta.runAttempt ?? record.runAttempt,
            recordedAt: record.recordedAt || record.timestamp || "",
          }
        : record;

      const attempt =
        parseAttempt(normalizedRecord.runAttempt) ?? artifactAttempt ?? 1;
      if (attempt > maxAttempt) continue;

      const recordedAt =
        typeof normalizedRecord.recordedAt === "string"
          ? normalizedRecord.recordedAt
          : "";
      const prev = byPartition.get(partitionId);
      if (
        !prev ||
        attempt > prev.attempt ||
        (attempt === prev.attempt && recordedAt >= prev.recordedAt)
      ) {
        byPartition.set(partitionId, {
          attempt,
          recordedAt,
          record: normalizedRecord,
        });
      }
    }
  }
  return byPartition;
}

function hasCompletedStructuredOutput(
  files,
  { stage, partitionId, priorLeg, maxAttempt },
) {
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

export function selectPendingPartitionsPlan({
  stage,
  stageFlags = "",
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
  const candidatePartitions = Array.isArray(parsed.partition)
    ? parsed.partition
    : [];
  const maxAttempt = parseAttempt(runAttempt) ?? 1;
  const defaultMatrix = (pending) => ({
    partition: pending.length > 0 ? pending : candidatePartitions.slice(0, 1),
  });

  const flags = parseStageFlags(stageFlags);
  if (
    flags.provider &&
    flags.provider !== "claude" &&
    flags.provider !== "anthropic"
  ) {
    return {
      run: false,
      pending: [],
      pendingMatrix: defaultMatrix([]),
      fallbackReason: "",
    };
  }

  const primaryKeyMissing =
    hasPrimaryKey === false ||
    String(hasPrimaryKey).trim().toLowerCase() === "false" ||
    flags.primary === "false";
  if (priorResult === "skipped" && primaryKeyMissing) {
    const pending = [...candidatePartitions];
    return {
      run: pending.length > 0,
      pending,
      pendingMatrix: defaultMatrix(pending),
      fallbackReason: pending.length > 0 ? "no-key" : "",
    };
  }

  if (flags.partitions === "1") {
    if (
      priorHandoff === "true" ||
      (priorResult === "failure" && priorFailureClass !== "max-turns")
    ) {
      const pending = [...candidatePartitions];
      const trimmedReason = String(priorHandoffReason || "").trim();
      const reason = VALID_FALLBACK_REASONS.has(trimmedReason)
        ? trimmedReason
        : "limit-stop";
      return {
        run: pending.length > 0,
        pending,
        pendingMatrix: defaultMatrix(pending),
        fallbackReason: pending.length > 0 ? reason : "",
      };
    }
    return {
      run: false,
      pending: [],
      pendingMatrix: defaultMatrix([]),
      fallbackReason: "",
    };
  }

  if (priorResult !== "success" && priorResult !== "failure") {
    return {
      run: false,
      pending: [],
      pendingMatrix: defaultMatrix([]),
      fallbackReason: "",
    };
  }

  const outputFiles =
    outputsDir && fs.existsSync(outputsDir) ? fs.readdirSync(outputsDir) : [];
  const telemetryByPartition = readPartitionTelemetryRecords({
    otelDir,
    stage,
    priorLeg,
    maxAttempt,
  });

  const pending = [];
  let fallbackReason = "";

  for (const item of candidatePartitions) {
    const partitionId = String(item.id);
    if (
      hasCompletedStructuredOutput(outputFiles, {
        stage,
        partitionId,
        priorLeg,
        maxAttempt,
      })
    ) {
      continue;
    }

    if (
      candidatePartitions.length === 1 &&
      priorResult === "success" &&
      priorHandoff === "true"
    ) {
      pending.push(item);
      continue;
    }

    const entry = telemetryByPartition.get(partitionId);
    if (entry) {
      if (isHandoffRecord(entry.record)) {
        pending.push(item);
        if (!fallbackReason) {
          fallbackReason = resolveFallbackReason(entry.record);
        }
      }
    }
  }

  if (pending.length > 0 && !fallbackReason) {
    const trimmedReason = String(priorHandoffReason || "").trim();
    fallbackReason = VALID_FALLBACK_REASONS.has(trimmedReason)
      ? trimmedReason
      : "limit-stop";
  }

  return {
    run: pending.length > 0,
    pending,
    pendingMatrix: defaultMatrix(pending),
    fallbackReason: pending.length > 0 ? fallbackReason : "",
  };
}

export function selectPendingPartitions({ core, env = process.env }) {
  const plan = selectPendingPartitionsPlan({
    stage: env.STAGE || env.LANE || "",
    stageFlags: env.STAGE_FLAGS || "",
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
  });
  core.setOutput("run", String(plan.run));
  core.setOutput("pending-matrix", JSON.stringify(plan.pendingMatrix));
  core.setOutput("fallback-reason", plan.fallbackReason);
  return plan;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const outputPath = process.env.GITHUB_OUTPUT || "";
  const core = {
    setOutput(name, value) {
      appendGithubOutputRaw(
        formatGithubOutputEntry(name, String(value)),
        outputPath,
      );
    },
  };
  selectPendingPartitions({ core, env: process.env });
}
