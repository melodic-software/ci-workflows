/**
 * Normalization of structured schema telemetry (`run-result`, `lifecycle-event`, `otel`)
 * and artifact JSONL records into canonical console `lane-outcome` events.
 * Zero Node builtins, zero I/O.
 */

import {
  asObj,
  inferSpendCategory,
  normalizeCredentialField,
  normalizeLifecycleEventRecord,
  normalizeModelsField,
  normalizeOutcomeToken,
  normalizeRunResultRecord,
  readNonNegNum,
  readTrimmedStr,
} from "./telemetry-schema-records.ts";

export { normalizeOutcomeToken };

const NON_OUTCOME_EVENT_KINDS = new Set([
  "e2e-lead-time",
  "pr-ci-hold",
  "merge-queue",
  "concurrency-sample",
  "pr-merge",
  "perf-check",
  "runner-queue-wait",
  "main-branch-ci",
  "main-branch-ci-coverage",
  "main-branch-coverage",
  "kpi-rollup",
]);

function readNormalizedUsage(
  rec: Record<string, unknown>,
  existingUsage: Record<string, unknown> | null,
  tokenUsage: Record<string, unknown> | null,
) {
  const input = readNonNegNum(
    existingUsage?.input,
    existingUsage?.inputTokens,
    existingUsage?.input_tokens,
    tokenUsage?.input,
    tokenUsage?.inputTokens,
    tokenUsage?.input_tokens,
    rec.inputTokens,
  );
  const output = readNonNegNum(
    existingUsage?.output,
    existingUsage?.outputTokens,
    existingUsage?.output_tokens,
    tokenUsage?.output,
    tokenUsage?.outputTokens,
    tokenUsage?.output_tokens,
    rec.outputTokens,
  );
  const cacheRead = readNonNegNum(
    existingUsage?.cacheRead,
    existingUsage?.cacheReadTokens,
    existingUsage?.cache_read_input_tokens,
    tokenUsage?.cacheRead,
    tokenUsage?.cacheReadTokens,
    tokenUsage?.cache_read_input_tokens,
    rec.cacheReadTokens,
  );
  const cacheCreation = readNonNegNum(
    existingUsage?.cacheCreation,
    existingUsage?.cacheCreationTokens,
    existingUsage?.cacheWriteTokens,
    existingUsage?.cache_creation_input_tokens,
    tokenUsage?.cacheCreation,
    tokenUsage?.cacheCreationTokens,
    tokenUsage?.cache_creation_input_tokens,
    rec.cacheCreationTokens,
    rec.cache_creation_input_tokens,
  );
  const hasUsage =
    existingUsage !== null ||
    tokenUsage !== null ||
    input !== undefined ||
    output !== undefined ||
    cacheRead !== undefined ||
    cacheCreation !== undefined;
  return hasUsage
    ? Object.freeze({
        input: input ?? 0,
        output: output ?? 0,
        cacheRead: cacheRead ?? 0,
        ...(cacheCreation !== undefined ? { cacheCreation } : {}),
      })
    : undefined;
}

/**
 * Normalize schema JSON/JSONL records (`run-result`, `lifecycle-event`, `otel`)
 * and artifact telemetry into canonical console records.
 */
export function normalizeConsoleTelemetryRecord(
  rec: Record<string, unknown>,
): Record<string, unknown> {
  if (Array.isArray(rec.resourceSpans)) return rec;
  if (typeof rec.kind === "string" && NON_OUTCOME_EVENT_KINDS.has(rec.kind)) {
    return rec;
  }
  if (
    rec.schemaVersion === 1 &&
    typeof rec.runId === "string" &&
    typeof rec.stage === "string" &&
    asObj(rec.usage) !== null &&
    asObj(rec.cost) !== null
  ) {
    return normalizeRunResultRecord(rec);
  }
  if (
    typeof rec.eventType === "string" &&
    typeof rec.traceparent === "string" &&
    asObj(rec.runRef) !== null
  ) {
    return normalizeLifecycleEventRecord(rec);
  }

  const tokenUsage = asObj(rec.tokenUsage);
  const existingUsage = asObj(rec.usage);
  const isOutcomeLike =
    rec.kind === "lane-outcome" ||
    tokenUsage !== null ||
    existingUsage !== null ||
    rec.credential !== undefined;
  if (!isOutcomeLike) return rec;

  const usage = readNormalizedUsage(rec, existingUsage, tokenUsage);
  const costUsd = readNonNegNum(rec.costUsd, rec.cost_usd, tokenUsage?.costUsd);
  const credential = normalizeCredentialField(rec);
  const stopReason = readTrimmedStr(rec.stopReason, rec.stop_reason);
  const fallbackReason = readTrimmedStr(
    rec.fallbackReason,
    rec.fallback_reason,
  );
  const failureClass = readTrimmedStr(
    rec.failureClass,
    rec.failure_class,
    rec.class,
  );
  const handoffReason = readTrimmedStr(rec.handoffReason, rec.handoff_reason);
  const turns = readNonNegNum(rec.turns, rec.num_turns, rec.turnsUsed);
  const maxTurns = readNonNegNum(rec.maxTurns, rec.max_turns);
  const models = normalizeModelsField(rec);
  const laneStr = readTrimmedStr(rec.lane, rec.capability, rec.stage) ?? "";
  const inferredCategory = inferSpendCategory(rec, laneStr);

  const next: Record<string, unknown> = { ...rec };
  delete next.credential;
  next.kind = typeof rec.kind === "string" ? rec.kind : "lane-outcome";
  if (usage !== undefined) next.usage = usage;
  if (costUsd !== undefined) next.costUsd = costUsd;
  if (credential !== undefined) next.credential = credential;
  if (stopReason !== undefined) next.stopReason = stopReason;
  if (fallbackReason !== undefined) next.fallbackReason = fallbackReason;
  if (failureClass !== undefined) next.failureClass = failureClass;
  if (typeof rec.handoff === "boolean") next.handoff = rec.handoff;
  if (handoffReason !== undefined) next.handoffReason = handoffReason;
  if (turns !== undefined) next.turns = turns;
  if (maxTurns !== undefined) next.maxTurns = maxTurns;
  if (models !== undefined) next.models = models;
  if (inferredCategory !== undefined) next.spendCategory = inferredCategory;
  return Object.freeze(next);
}
