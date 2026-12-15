/**
 * Normalizers for canonical `run-result` and `lifecycle-event` records
 * into console `lane-outcome` telemetry objects.
 * Zero Node builtins, zero I/O.
 */

import { sanitizeCredentialToken } from "./kpi-types.ts";

const AI_MAINTENANCE_LANES = new Set([
  "upstream-apply-changelog",
  "run-mutation-tests",
  "mutation-testing",
  "tidy-code",
  "code-tidying",
  "scan-architecture",
  "architecture-scanning",
  "measure-skill-edit",
  "file-demotion-issues",
  "analyze-telemetry",
  "telemetry-analysis",
]);

const AI_EVAL_LANES = new Set(["pr-run-plugin-evals"]);

const TRACEPARENT_HEX_PATTERN =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/iu;

export function asObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readNonNegNum(...values: unknown[]): number | undefined {
  for (const val of values) {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
  }
  return undefined;
}

export function readTrimmedStr(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string" && val.trim() !== "") return val.trim();
  }
  return undefined;
}

export function normalizeOutcomeToken(
  raw: unknown,
): "success" | "failure" | "timeout" | "skip" | "cancellation" {
  const norm = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (
    norm === "pass" ||
    norm === "passed" ||
    norm === "success" ||
    norm === "ok" ||
    norm === "completed"
  ) {
    return "success";
  }
  if (norm === "skip" || norm === "skipped") return "skip";
  if (norm === "cancelled" || norm === "cancellation" || norm === "canceled") {
    return "cancellation";
  }
  if (norm === "timeout" || norm === "timed_out") return "timeout";
  return "failure";
}

function parseTraceIds(traceparent: unknown): {
  readonly traceId?: string | undefined;
  readonly spanId?: string | undefined;
} {
  if (typeof traceparent !== "string") return {};
  const match = TRACEPARENT_HEX_PATTERN.exec(traceparent.trim().toLowerCase());
  if (!match) return {};
  return { traceId: match[2], spanId: match[3] };
}

export function normalizeCredentialField(
  rec: Record<string, unknown>,
): string | undefined {
  const raw = rec.credential;
  if (typeof raw === "string") {
    return sanitizeCredentialToken(raw) ?? undefined;
  }
  const obj = asObj(raw);
  if (obj) {
    return (
      sanitizeCredentialToken(obj.secret) ??
      sanitizeCredentialToken(obj.role) ??
      sanitizeCredentialToken(obj.kind) ??
      undefined
    );
  }
  return (
    sanitizeCredentialToken(rec.credentialSecretName) ??
    sanitizeCredentialToken(rec.credential_secret_name) ??
    sanitizeCredentialToken(rec.credentialRef) ??
    undefined
  );
}

export function normalizeModelsField(
  rec: Record<string, unknown>,
): readonly string[] | undefined {
  const seen = new Set<string>();
  const source = Array.isArray(rec.models)
    ? rec.models
    : Array.isArray(rec.modelsUsed)
      ? rec.modelsUsed
      : null;
  if (source !== null) {
    for (const item of source) {
      if (typeof item === "string" && item.trim() !== "") seen.add(item.trim());
    }
  } else if (typeof rec.model === "string" && rec.model.trim() !== "") {
    seen.add(rec.model.trim());
  }
  return seen.size > 0 ? Object.freeze([...seen].slice(0, 8)) : undefined;
}

export function inferSpendCategory(
  rec: Record<string, unknown>,
  lane: string,
): "evals" | "maintenance" | undefined {
  if (rec.spendCategory !== undefined || rec.category !== undefined) {
    return undefined;
  }
  const lower = lane.trim().toLowerCase();
  if (AI_EVAL_LANES.has(lower)) return "evals";
  if (AI_MAINTENANCE_LANES.has(lower)) return "maintenance";
  return undefined;
}

export function normalizeRunResultRecord(
  rec: Record<string, unknown>,
): Record<string, unknown> {
  const usage = asObj(rec.usage);
  const cost = asObj(rec.cost);
  const traceIds = parseTraceIds(rec.traceparent);
  const lane = readTrimmedStr(rec.capability, rec.stage) ?? "unknown";
  const stage = readTrimmedStr(rec.stage) ?? lane;
  const input = readNonNegNum(usage?.inputTokens, usage?.input) ?? 0;
  const output = readNonNegNum(usage?.outputTokens, usage?.output) ?? 0;
  const cacheRead =
    readNonNegNum(usage?.cacheReadTokens, usage?.cacheRead) ?? 0;
  const cacheCreation = readNonNegNum(
    usage?.cacheWriteTokens,
    usage?.cacheCreation,
    usage?.cacheCreationTokens,
  );
  const costUsd = readNonNegNum(cost?.amountUsd, rec.costUsd);
  const credential = normalizeCredentialField(rec);
  const models = normalizeModelsField(rec);
  const category = inferSpendCategory(rec, lane);
  const workItemRef = asObj(rec.workItemRef);
  const changeRef = asObj(rec.changeRef);
  const entityKind = changeRef ? "pr" : workItemRef ? "issue" : undefined;
  const entityId = readTrimmedStr(changeRef?.id, workItemRef?.id);
  const traceId = readTrimmedStr(rec.traceId, traceIds.traceId);
  const spanId = readTrimmedStr(rec.spanId, traceIds.spanId);
  const parentSpanId = readTrimmedStr(rec.parentSpanId);
  const failureClass = readTrimmedStr(rec.failureClass);
  const stopReason = readTrimmedStr(rec.stopReason);
  const handoffReason = readTrimmedStr(rec.handoffReason);
  const durationMs = readNonNegNum(rec.durationMs);
  const turns = readNonNegNum(rec.turnsUsed);
  const maxTurns = readNonNegNum(rec.maxTurns);
  const recordedAt = readTrimmedStr(rec.recordedAt);

  return Object.freeze({
    schemaVersion: 1 as const,
    kind: "lane-outcome",
    runId: rec.runId,
    ...(typeof rec.runAttempt === "number"
      ? { runAttempt: rec.runAttempt }
      : {}),
    ...(traceId ? { traceId } : {}),
    ...(spanId ? { spanId } : {}),
    ...(parentSpanId ? { parentSpanId } : {}),
    lane,
    stage,
    outcome: normalizeOutcomeToken(rec.status),
    ...(rec.status === "skip" ? { skipped: true } : {}),
    ...(credential !== undefined ? { credential } : {}),
    ...(failureClass ? { failureClass } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(typeof rec.handoff === "boolean" ? { handoff: rec.handoff } : {}),
    ...(handoffReason ? { handoffReason } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(turns !== undefined ? { turns } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(models ? { models } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(entityKind ? { entityKind } : {}),
    ...(entityId ? { entityId } : {}),
    ...(category ? { spendCategory: category } : {}),
    usage: Object.freeze({
      input,
      output,
      cacheRead,
      ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    }),
    ...(recordedAt ? { recordedAt } : {}),
  });
}

export function normalizeLifecycleEventRecord(
  rec: Record<string, unknown>,
): Record<string, unknown> {
  const meta = asObj(rec.dispatchMetadata) ?? {};
  const runRef = asObj(rec.runRef);
  const workItemRef = asObj(rec.workItemRef);
  const changeRef = asObj(rec.changeRef);
  const traceIds = parseTraceIds(rec.traceparent);
  const lane = readTrimmedStr(meta.capability, rec.stage) ?? "unknown";
  const stage = readTrimmedStr(rec.stage) ?? lane;
  const rawOutcome = readTrimmedStr(meta.outcome, rec.status);
  const outcome =
    rawOutcome === "handed-off" ? "failure" : normalizeOutcomeToken(rawOutcome);
  const category = inferSpendCategory(rec, lane);
  const entityKind = readTrimmedStr(
    meta.entityKind,
    changeRef ? "pr" : workItemRef ? "issue" : undefined,
  );
  const entityId = readTrimmedStr(
    meta.entityId,
    changeRef?.id,
    workItemRef?.id,
  );
  const legId = readTrimmedStr(meta.legId);
  const shardId = readTrimmedStr(meta.partitionId);
  const failureClass = readTrimmedStr(meta.failureClass);
  const handoffReason = readTrimmedStr(meta.handoffReason);
  const fallbackReason = readTrimmedStr(meta.fallbackReason);
  const stopReason = readTrimmedStr(meta.stopReason);
  const repository = readTrimmedStr(rec.repository);

  return Object.freeze({
    schemaVersion: 1 as const,
    kind: "lane-outcome",
    ...(repository ? { repository } : {}),
    ...(traceIds.traceId ? { traceId: traceIds.traceId } : {}),
    ...(traceIds.spanId ? { spanId: traceIds.spanId } : {}),
    ...(typeof meta.parentSpanId === "string" && meta.parentSpanId
      ? { parentSpanId: meta.parentSpanId }
      : {}),
    ...(runRef?.id !== undefined || meta.runId !== undefined
      ? { runId: meta.runId ?? runRef?.id }
      : {}),
    ...(typeof runRef?.attempt === "number"
      ? { runAttempt: runRef.attempt }
      : {}),
    lane,
    stage,
    outcome,
    ...(outcome === "skip" ? { skipped: true } : {}),
    ...(legId ? { legId } : {}),
    ...(shardId ? { shardId } : {}),
    ...(failureClass ? { failureClass } : {}),
    ...(typeof meta.handoff === "boolean" || rec.status === "handed-off"
      ? {
          handoff:
            (typeof meta.handoff === "boolean" && meta.handoff) ||
            rec.status === "handed-off",
        }
      : {}),
    ...(handoffReason ? { handoffReason } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(entityKind ? { entityKind } : {}),
    ...(entityId ? { entityId } : {}),
    ...(category ? { spendCategory: category } : {}),
    recordedAt: readTrimmedStr(rec.timestamp) ?? "",
  });
}
