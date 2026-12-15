/**
 * Strict boundary coercion for repo conventions and collector metadata in dashboard snapshots.
 * Zero I/O.
 */

import type {
  CollectionStatus,
  CollectorErrorEntry,
  CollectorMetadata,
  MainRedInterval,
  RateLimitBudgetState,
  RepoConventionSummary,
  RepoMainRedBreakdown,
  RunnerQueueWaitSummary,
  UnattendedMergeDemotion,
  WorktreeAuditReport,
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

function isExplicitTrue(value: unknown): boolean {
  return typeof value === "boolean" && value;
}

function isExplicitFalse(value: unknown): boolean {
  return typeof value === "boolean" && !value;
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
        hasAutomationConfig: isExplicitTrue(r.hasAutomationConfig),
        configValid: isExplicitTrue(r.configValid),
        configError:
          typeof r.configError === "string" && r.configError.trim() !== ""
            ? r.configError
            : null,
        enabledStages: toStrArray(r.enabledStages),
        disabledStages: toStrArray(r.disabledStages),
        conwipEnabled: isExplicitTrue(r.conwipEnabled),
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
const COLLECTION_STATES = new Set(["active", "paused", "budget-reserve"]);

function sanitizeCollection(raw: unknown): CollectionStatus | null {
  const r = asRecord(raw);
  const pollIntervalMs = toNullableFiniteNumber(r.pollIntervalMs);
  if (!COLLECTION_STATES.has(String(r.state)) || pollIntervalMs === null) {
    return null;
  }
  return Object.freeze({
    state: r.state as CollectionStatus["state"],
    enabled: !isExplicitFalse(r.enabled),
    pollIntervalMs,
    budgetReserve: toFiniteNumber(r.budgetReserve),
    source: r.source === "app" ? "app" : "config",
    message: toStr(r.message),
    ...(typeof r.updatedAt === "string" ? { updatedAt: r.updatedAt } : {}),
    ...(typeof r.resumeAt === "string" ? { resumeAt: r.resumeAt } : {}),
  });
}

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
  const collection = sanitizeCollection(r.collection);

  return Object.freeze({
    discoveryMode: mode,
    ...(collection ? { collection } : {}),
    ...(typeof r.startedAt === "string" ? { startedAt: r.startedAt } : {}),
    ...(typeof r.latestEventAt === "string"
      ? { latestEventAt: r.latestEventAt }
      : {}),
    ...(typeof r.completedAt === "string"
      ? { completedAt: r.completedAt }
      : {}),
    ...(typeof r.lastSuccessAt === "string"
      ? { lastSuccessAt: r.lastSuccessAt }
      : {}),
    ...(typeof r.since === "string" ? { since: r.since } : {}),
    ...(typeof r.cacheEntries === "number"
      ? { cacheEntries: toFiniteNumber(r.cacheEntries) }
      : {}),
    ...(Array.isArray(r.historyLimits)
      ? {
          historyLimits: r.historyLimits.map((entry) => {
            const e = asRecord(entry);
            return {
              repository: toStr(e.repository),
              message: toStr(e.message),
            };
          }),
        }
      : {}),
    ...(r.durationsMs
      ? {
          durationsMs: Object.fromEntries(
            Object.entries(asRecord(r.durationsMs)).map(([k, v]) => [
              k,
              toFiniteNumber(v),
            ]),
          ),
        }
      : {}),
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

export function sanitizeMainRedByRepo(
  raw: unknown,
): readonly RepoMainRedBreakdown[] {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const out: RepoMainRedBreakdown[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    const repository = toStr(rec.repository).trim();
    const durationMs = toNullableFiniteNumber(rec.durationMs);
    if (!repository || durationMs === null || durationMs < 0) continue;
    const rawIntervals = Array.isArray(rec.intervals) ? rec.intervals : [];
    const intervals: MainRedInterval[] = [];
    for (const iv of rawIntervals) {
      const ivRec = asRecord(iv);
      const startAt = toStr(ivRec.startAt).trim();
      const endAt = toStr(ivRec.endAt).trim();
      const spanMs = toNullableFiniteNumber(ivRec.durationMs);
      if (!startAt || !endAt || spanMs === null || spanMs < 0) continue;
      intervals.push(
        Object.freeze({ startAt, endAt, durationMs: Math.round(spanMs) }),
      );
    }
    const currentlyRed =
      typeof rec.currentlyRed === "boolean" ? rec.currentlyRed : undefined;
    const rollsOffAt =
      typeof rec.rollsOffAt === "string" && rec.rollsOffAt.trim() !== ""
        ? rec.rollsOffAt.trim()
        : rec.rollsOffAt === null
          ? null
          : undefined;
    const nextRollOffAt =
      typeof rec.nextRollOffAt === "string" && rec.nextRollOffAt.trim() !== ""
        ? rec.nextRollOffAt.trim()
        : rec.nextRollOffAt === null
          ? null
          : undefined;
    out.push(
      Object.freeze({
        repository,
        durationMs: Math.round(durationMs),
        intervals: Object.freeze(intervals),
        ...(currentlyRed !== undefined ? { currentlyRed } : {}),
        ...(rollsOffAt !== undefined ? { rollsOffAt } : {}),
        ...(nextRollOffAt !== undefined ? { nextRollOffAt } : {}),
      }),
    );
  }
  out.sort(
    (a, b) =>
      b.durationMs - a.durationMs || a.repository.localeCompare(b.repository),
  );
  return Object.freeze(out);
}

export function sanitizeRunnerQueueWait(
  raw: unknown,
): RunnerQueueWaitSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = asRecord(raw);
  const sampleCount = toNullableFiniteNumber(rec.sampleCount);
  if (sampleCount === null || sampleCount < 0) return undefined;
  return Object.freeze({
    sampleCount: Math.round(sampleCount),
    breachCount: Math.max(0, Math.round(toFiniteNumber(rec.breachCount))),
    p50Ms: toNullableFiniteNumber(rec.p50Ms),
    p95Ms: toNullableFiniteNumber(rec.p95Ms),
    maxMs: toNullableFiniteNumber(rec.maxMs),
    thresholdMs: toFiniteNumber(rec.thresholdMs, 300_000),
    sustained: isExplicitTrue(rec.sustained),
  });
}

export function sanitizeBudgetState(
  raw: RateLimitBudgetState,
): RateLimitBudgetState {
  const r = asRecord(raw);
  return Object.freeze({
    requestsSent: toFiniteNumber(r.requestsSent),
    notModifiedHits: toFiniteNumber(r.notModifiedHits),
    remaining: toNullableFiniteNumber(r.remaining),
    limit: toNullableFiniteNumber(r.limit),
    resetAtIso: typeof r.resetAtIso === "string" ? r.resetAtIso : null,
    peakUtilizationRatio: toFiniteNumber(r.peakUtilizationRatio),
  });
}

export function sanitizeUnattendedMergeDemotions(
  raw: unknown,
): readonly UnattendedMergeDemotion[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: UnattendedMergeDemotion[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    const num = toNullableFiniteNumber(rec.number);
    if (num === null || num <= 0) continue;
    const url =
      typeof rec.url === "string" && /^https?:\/\//iu.test(rec.url.trim())
        ? rec.url.trim()
        : undefined;
    const createdAt =
      typeof rec.createdAt === "string" && rec.createdAt.trim() !== ""
        ? rec.createdAt.trim()
        : undefined;
    out.push(
      Object.freeze({
        number: Math.trunc(num),
        signal: toStr(rec.signal, "unknown").trim() || "unknown",
        sha: toStr(rec.sha).trim(),
        title: toStr(rec.title, `Demotion #${Math.trunc(num)}`),
        ...(url ? { url } : {}),
        ...(createdAt ? { createdAt } : {}),
      }),
    );
  }
  return out.length > 0 ? Object.freeze(out) : undefined;
}

export function sanitizeWorktreeReport(
  raw: WorktreeAuditReport,
  fallbackObservedAt: string,
): WorktreeAuditReport {
  const r = asRecord(raw);
  const rawEntries = Array.isArray(r.entries) ? r.entries : [];
  const entries = Object.freeze(
    rawEntries.map((entry) => {
      const wt = asRecord(entry);
      const reasons = Array.isArray(wt.reasons)
        ? wt.reasons.map((item) => String(item ?? ""))
        : [];
      return Object.freeze({
        path: toStr(wt.path),
        ...(typeof wt.repository === "string"
          ? { repository: wt.repository }
          : {}),
        ...(typeof wt.statusChecked === "boolean"
          ? { statusChecked: wt.statusChecked }
          : {}),
        branch: toStr(wt.branch),
        headSha: toStr(wt.headSha),
        dirty: isExplicitTrue(wt.dirty),
        detached: isExplicitTrue(wt.detached),
        locked: isExplicitTrue(wt.locked),
        stale: isExplicitTrue(wt.stale),
        reasons: Object.freeze(reasons),
      });
    }),
  );

  return Object.freeze({
    schemaVersion: 1 as const,
    observedAt: toStr(r.observedAt, fallbackObservedAt) || fallbackObservedAt,
    readOnly: true as const,
    totalWorktrees: toFiniteNumber(r.totalWorktrees, entries.length),
    dirtyCount: toFiniteNumber(r.dirtyCount),
    staleCount: toFiniteNumber(r.staleCount),
    lockedCount: toFiniteNumber(r.lockedCount),
    entries,
  });
}

export function sanitizeEvidence(repo: Record<string, unknown>) {
  return {
    ...(isExplicitTrue(repo.stale) ? { stale: true } : {}),
    ...(isExplicitTrue(repo.defaultLimit) ? { defaultLimit: true } : {}),
    ...(typeof repo.lastSuccessAt === "string"
      ? { lastSuccessAt: repo.lastSuccessAt }
      : {}),
    ...(Array.isArray(repo.gaps)
      ? {
          gaps: repo.gaps.map((entry) => {
            const g = asRecord(entry);
            return {
              source: toStr(g.source),
              reason: toStr(g.reason),
              ...(typeof g.pr === "number" && Number.isSafeInteger(g.pr)
                ? { pr: g.pr }
                : {}),
            };
          }),
        }
      : {}),
  };
}
