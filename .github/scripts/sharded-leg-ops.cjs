"use strict";

const fs = require("node:fs");
const path = require("node:path");

const HANDOFF_FAILURE_CLASSES = new Set([
  "rate-limit",
  "limit-stop",
  "credit-stop",
  "auth",
  "api-keys-disabled",
]);

const VALID_FALLBACK_REASONS = new Set([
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

function isHandoffRecord(record) {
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

function resolveFallbackReason(record) {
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

function readShardTelemetryRecords({ otelDir, lane, priorLeg, maxAttempt }) {
  const byShard = new Map();
  const legRe = new RegExp(`^s(.+?)-${escapeRegExp(priorLeg)}$`, "u");
  const artifactRe = new RegExp(
    `^factory-otel-${escapeRegExp(lane)}-s(.+?)-${escapeRegExp(priorLeg)}-(\\d+)$`,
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
    const artifactShardId = artifactMatch ? artifactMatch[1] : null;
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
      const isLaneOutcome =
        record.kind === "lane-outcome" ||
        (record.v === 1 && typeof record.lane === "string");
      if (!isLaneOutcome) continue;
      if (lane && typeof record.lane === "string" && record.lane !== lane) {
        continue;
      }

      let shardId = null;
      if (typeof record.legId === "string" && record.legId.trim()) {
        const legMatch = legRe.exec(record.legId.trim());
        if (!legMatch) continue;
        shardId = legMatch[1];
      } else if (artifactShardId) {
        shardId = artifactShardId;
      }
      if (!shardId) continue;

      const attempt = parseAttempt(record.runAttempt) ?? artifactAttempt ?? 1;
      if (attempt > maxAttempt) continue;

      const recordedAt =
        typeof record.recordedAt === "string" ? record.recordedAt : "";
      const prev = byShard.get(shardId);
      if (
        !prev ||
        attempt > prev.attempt ||
        (attempt === prev.attempt && recordedAt >= prev.recordedAt)
      ) {
        byShard.set(shardId, { attempt, recordedAt, record });
      }
    }
  }
  return byShard;
}

function hasCompletedStructuredOutput(
  files,
  { lane, shardId, priorLeg, maxAttempt },
) {
  const re = new RegExp(
    `^factory-structured-output-${escapeRegExp(lane)}-s${escapeRegExp(shardId)}-${escapeRegExp(priorLeg)}-(\\d+)\\.json$`,
    "u",
  );
  return files.some((fileName) => {
    const match = re.exec(fileName);
    return match !== null && Number(match[1]) <= maxAttempt;
  });
}

function selectPendingShardsPlan({
  lane,
  priorLeg,
  priorResult,
  priorHandoff = "",
  priorHandoffReason = "",
  useApiKey = true,
  hasPrimaryKey = true,
  shardMatrixJson = '{"shard":[]}',
  outputsDir = "",
  otelDir = "",
  runAttempt = "1",
}) {
  const parsed = JSON.parse(shardMatrixJson || '{"shard":[]}');
  const candidateShards = Array.isArray(parsed.shard) ? parsed.shard : [];
  const maxAttempt = parseAttempt(runAttempt) ?? 1;
  const defaultMatrix = (pending) => ({
    shard: pending.length > 0 ? pending : candidateShards.slice(0, 1),
  });

  if (
    priorLeg === "api-key" &&
    priorResult === "skipped" &&
    (!useApiKey || !hasPrimaryKey)
  ) {
    return {
      run: candidateShards.length > 0,
      pending: candidateShards,
      pendingMatrix: defaultMatrix(candidateShards),
      fallbackReason: !useApiKey ? "api-keys-disabled" : "no-key",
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
  const telemetryByShard = readShardTelemetryRecords({
    otelDir,
    lane,
    priorLeg,
    maxAttempt,
  });

  const pending = [];
  let fallbackReason = "";

  for (const shard of candidateShards) {
    const shardId = String(shard.id);
    if (
      hasCompletedStructuredOutput(outputFiles, {
        lane,
        shardId,
        priorLeg,
        maxAttempt,
      })
    ) {
      continue;
    }

    const entry = telemetryByShard.get(shardId);
    if (entry) {
      if (isHandoffRecord(entry.record)) {
        pending.push(shard);
        if (!fallbackReason) {
          fallbackReason = resolveFallbackReason(entry.record);
        }
      }
      continue;
    }

    if (
      candidateShards.length === 1 &&
      priorResult === "success" &&
      priorHandoff === "true"
    ) {
      pending.push(shard);
    }
  }

  if (pending.length > 0 && !fallbackReason) {
    const trimmedReason = String(priorHandoffReason || "").trim();
    fallbackReason = VALID_FALLBACK_REASONS.has(trimmedReason)
      ? trimmedReason
      : priorLeg === "api-key"
        ? "credit-stop"
        : "limit-stop";
  }

  return {
    run: pending.length > 0,
    pending,
    pendingMatrix: defaultMatrix(pending),
    fallbackReason: pending.length > 0 ? fallbackReason : "",
  };
}

function selectPendingShards({ core, env = process.env }) {
  const plan = selectPendingShardsPlan({
    lane: env.LANE || "",
    priorLeg: env.PRIOR_LEG || "",
    priorResult: env.PRIOR_RESULT || "",
    priorHandoff: env.PRIOR_HANDOFF || "",
    priorHandoffReason: env.PRIOR_HANDOFF_REASON || "",
    useApiKey: env.USE_API_KEY !== "false",
    hasPrimaryKey: env.HAS_PRIMARY_KEY !== "false",
    shardMatrixJson: env.SHARD_MATRIX || '{"shard":[]}',
    outputsDir: env.OUT_DIR || "",
    otelDir: env.OTEL_DIR || "",
    runAttempt: env.RUN_ATTEMPT || "1",
  });
  core.setOutput("run", String(plan.run));
  core.setOutput("pending-matrix", JSON.stringify(plan.pendingMatrix));
  core.setOutput("fallback-reason", plan.fallbackReason);
  return plan;
}

if (require.main === module) {
  const outputPath = process.env.GITHUB_OUTPUT || "";
  const core = {
    setOutput(name, value) {
      const line = `${name}=${String(value)}\n`;
      if (outputPath) {
        fs.appendFileSync(outputPath, line, "utf8");
      } else {
        process.stdout.write(line);
      }
    },
  };
  selectPendingShards({ core, env: process.env });
}

module.exports = {
  HANDOFF_FAILURE_CLASSES,
  VALID_FALLBACK_REASONS,
  isHandoffRecord,
  readShardTelemetryRecords,
  resolveFallbackReason,
  selectPendingShards,
  selectPendingShardsPlan,
};
