/**
 * Pure stream-result metadata extractors with split timestamp and numeric parsers
 * (zero combined `And`/`Or` helper names, zero Node builtins).
 */

import type { AgentUsage } from "#shared/kernel/index.ts";

/** Normalizes a numeric Unix epoch value (seconds or milliseconds) to an ISO-8601 UTC string. */
export function normalizeEpochTimestamp(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  const ms = value >= 1_000_000_000_000 ? value : value * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Normalizes an ISO-8601 timestamp or numeric string to canonical UTC ISO string. */
export function normalizeIsoTimestamp(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    return normalizeEpochTimestamp(Number(trimmed));
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return new Date(parsed).toISOString();
}

/** Dispatches unknown reset-timestamp inputs across numeric epochs and ISO strings. */
export function normalizeResetTimestamp(raw: unknown): string | null {
  if (typeof raw === "number") {
    return normalizeEpochTimestamp(raw);
  }
  if (typeof raw === "string") {
    return normalizeIsoTimestamp(raw);
  }
  return null;
}

function asFiniteNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

/** Extracts total USD cost from heterogeneous CLI result payloads without synthesizing unprinted spend. */
export function extractResultCostUsd(
  record: Readonly<Record<string, unknown>>,
): number | null {
  const candidates = [
    record.total_cost_usd,
    record.cost_usd,
    record.costUsd,
    (record.cost as Record<string, unknown> | undefined)?.amountUsd,
    (record.usage as Record<string, unknown> | undefined)?.cost_usd,
  ];
  for (const candidate of candidates) {
    const parsed = asFiniteNumber(candidate);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

/** Extracts non-negative integer duration in milliseconds from CLI result payloads. */
export function extractResultDurationMs(
  record: Readonly<Record<string, unknown>>,
): number | null {
  const candidates = [record.duration_ms, record.durationMs, record.elapsed_ms];
  for (const candidate of candidates) {
    const parsed = asFiniteNumber(candidate);
    if (parsed !== null) {
      return Math.trunc(parsed);
    }
  }
  return null;
}

/** Extracts reset timestamp from structured stream payloads or rate-limit headers. */
export function extractResetsAt(
  record: Readonly<Record<string, unknown>>,
): string | null {
  const candidates = [
    record.resets_at,
    record.resetsAt,
    record.reset_at,
    record.resetAt,
    record.rate_limit_reset,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeResetTimestamp(candidate);
    if (normalized !== null) {
      return normalized;
    }
  }
  return null;
}

/** Returns a canonical zero-initialized `AgentUsage` object. */
export function emptyAgentUsage(): AgentUsage {
  return Object.freeze({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    contextWindowTokens: null,
  });
}

/** Accumulates usage fields deterministically without mutating inputs. */
export function mergeAgentUsage(
  base: AgentUsage,
  delta: Partial<AgentUsage>,
): AgentUsage {
  const contextWindow =
    delta.contextWindowTokens !== undefined
      ? delta.contextWindowTokens
      : base.contextWindowTokens;

  return Object.freeze({
    inputTokens:
      base.inputTokens + Math.max(0, Math.trunc(delta.inputTokens ?? 0)),
    outputTokens:
      base.outputTokens + Math.max(0, Math.trunc(delta.outputTokens ?? 0)),
    cacheReadTokens:
      base.cacheReadTokens +
      Math.max(0, Math.trunc(delta.cacheReadTokens ?? 0)),
    cacheWriteTokens:
      base.cacheWriteTokens +
      Math.max(0, Math.trunc(delta.cacheWriteTokens ?? 0)),
    reasoningTokens:
      base.reasoningTokens +
      Math.max(0, Math.trunc(delta.reasoningTokens ?? 0)),
    contextWindowTokens: contextWindow,
  });
}
