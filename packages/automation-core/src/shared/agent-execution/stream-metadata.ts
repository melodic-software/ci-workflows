import type { AgentUsage } from "#shared/kernel/index.ts";
import { toNonNegativeInt } from "#shared/telemetry/otel-telemetry.ts";

export function normalizeEpochTimestamp(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  const ms = value >= 1_000_000_000_000 ? value : value * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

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

function firstParsed<T>(
  candidates: readonly unknown[],
  parse: (candidate: unknown) => T | null,
): T | null {
  for (const candidate of candidates) {
    const parsed = parse(candidate);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

export function extractResultCostUsd(record: Readonly<Record<string, unknown>>): number | null {
  return firstParsed(
    [
      record.total_cost_usd,
      record.cost_usd,
      record.costUsd,
      (record.cost as Record<string, unknown> | undefined)?.amountUsd,
      (record.usage as Record<string, unknown> | undefined)?.cost_usd,
    ],
    asFiniteNumber,
  );
}

export function extractResultDurationMs(record: Readonly<Record<string, unknown>>): number | null {
  const parsed = firstParsed(
    [record.duration_ms, record.durationMs, record.elapsed_ms],
    asFiniteNumber,
  );
  return parsed === null ? null : Math.trunc(parsed);
}

export function extractResetsAt(record: Readonly<Record<string, unknown>>): string | null {
  return firstParsed(
    [record.resets_at, record.resetsAt, record.reset_at, record.resetAt, record.rate_limit_reset],
    normalizeResetTimestamp,
  );
}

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

export function mergeAgentUsage(base: AgentUsage, delta: Partial<AgentUsage>): AgentUsage {
  const contextWindow =
    delta.contextWindowTokens === undefined ? base.contextWindowTokens : delta.contextWindowTokens;

  return Object.freeze({
    inputTokens: base.inputTokens + toNonNegativeInt(delta.inputTokens ?? 0),
    outputTokens: base.outputTokens + toNonNegativeInt(delta.outputTokens ?? 0),
    cacheReadTokens: base.cacheReadTokens + toNonNegativeInt(delta.cacheReadTokens ?? 0),
    cacheWriteTokens: base.cacheWriteTokens + toNonNegativeInt(delta.cacheWriteTokens ?? 0),
    reasoningTokens: base.reasoningTokens + toNonNegativeInt(delta.reasoningTokens ?? 0),
    contextWindowTokens: contextWindow,
  });
}
