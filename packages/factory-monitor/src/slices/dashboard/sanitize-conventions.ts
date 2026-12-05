/**
 * Strict boundary coercion for repo conventions and collector metadata in dashboard snapshots.
 * Zero I/O.
 */

import type {
  CollectorErrorEntry,
  CollectorMetadata,
  RepoConventionSummary,
} from "../../shared/types.ts";
import { toFiniteNumber, toNullableFiniteNumber } from "./formatters.ts";

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toStr(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function toStrArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(
    value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
}

export function sanitizeRepoConventions(
  raw: readonly RepoConventionSummary[],
): readonly RepoConventionSummary[] {
  if (!Array.isArray(raw)) return Object.freeze([]);
  return Object.freeze(
    raw.map((entry) => {
      const r = asRecord(entry);
      return Object.freeze({
        repository: toStr(r.repository, "unknown"),
        hasFactoryConfig: r.hasFactoryConfig === true,
        configValid: r.configValid === true,
        configError:
          typeof r.configError === "string" && r.configError.trim() !== ""
            ? r.configError
            : null,
        enabledStages: toStrArray(r.enabledStages),
        disabledStages: toStrArray(r.disabledStages),
        conwipEnabled: r.conwipEnabled === true,
        conwipLowWater: toNullableFiniteNumber(r.conwipLowWater),
        conwipHighWater: toNullableFiniteNumber(r.conwipHighWater),
        defaultAdapter: toStr(r.defaultAdapter, "none") || "none",
        configuredReviewers: toStrArray(r.configuredReviewers),
        executionMode: toStr(r.executionMode, "none") || "none",
        runnerDefault: toStr(r.runnerDefault, "none") || "none",
      });
    }),
  );
}

const VALID_DISCOVERY_MODES = new Set(["org", "configured", "offline"]);

export function sanitizeCollectorMetadata(
  raw: CollectorMetadata,
): CollectorMetadata {
  const r = asRecord(raw);
  const mode = VALID_DISCOVERY_MODES.has(String(r.discoveryMode))
    ? (r.discoveryMode as CollectorMetadata["discoveryMode"])
    : "configured";
  const rawErrors = Array.isArray(r.errors) ? r.errors : [];
  const errors: readonly CollectorErrorEntry[] = Object.freeze(
    rawErrors.map((entry) => {
      const e = asRecord(entry);
      return Object.freeze({
        repository: toStr(e.repository, "*"),
        message: toStr(e.message, "unknown error"),
      });
    }),
  );
  const pollIntervalMs = toNullableFiniteNumber(r.pollIntervalMs);
  const cycleCount = toNullableFiniteNumber(r.cycleCount);

  return Object.freeze({
    discoveryMode: mode,
    ...(typeof r.org === "string" && r.org.trim() !== ""
      ? { org: r.org.trim() }
      : {}),
    ...(pollIntervalMs !== null && pollIntervalMs > 0
      ? { pollIntervalMs }
      : {}),
    ...(typeof r.tokenSource === "string" && r.tokenSource.trim() !== ""
      ? { tokenSource: r.tokenSource.trim() }
      : {}),
    ...(cycleCount !== null ? { cycleCount: toFiniteNumber(cycleCount) } : {}),
    errors,
  });
}
