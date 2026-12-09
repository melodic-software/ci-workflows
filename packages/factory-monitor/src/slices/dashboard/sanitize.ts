/**
 * Strict boundary coercion for untrusted dashboard JSON inputs.
 * Zero I/O. Ensures every numeric field is a finite number (or null) before view-model calculation or rendering.
 */

import type { KpiRollup } from "@melodic-software/factory-core";
import type {
  BottleneckFinding,
  BottlenecksReport,
  FleetStatusReport,
  PerfBudgetOffender,
  RateLimitBudgetState,
  RepoFleetStatus,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import { toFiniteNumber, toNullableFiniteNumber } from "./formatters.ts";
import {
  sanitizeMainRedByRepo,
  sanitizeRunnerQueueWait,
} from "./sanitize-conventions.ts";

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toStr(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function toFiniteNumberArray(value: unknown): readonly number[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(
    value.filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v),
    ),
  );
}

export function sanitizeKpiRollup(
  raw: KpiRollup,
  fallbackObservedAt: string,
): KpiRollup {
  const r = asRecord(raw);
  const lead = asRecord(r.e2eLeadTime);
  const skip = asRecord(r.workflowSkipRepeat);
  const churn = asRecord(r.prCiHoldChurn);
  const mq = asRecord(r.mergeQueue);
  const conc = asRecord(r.concurrencySaturation);
  const tok = asRecord(r.tokenUsage);
  const auto = asRecord(r.autonomousMerge);
  const rev = asRecord(r.postMergeRevert);
  const perf = asRecord(r.perfBudget);

  return Object.freeze({
    schemaVersion: 1 as const,
    generatedAt: toStr(r.generatedAt, fallbackObservedAt) || fallbackObservedAt,
    e2eLeadTime: Object.freeze({
      count: toFiniteNumber(lead.count),
      p50Ms: toNullableFiniteNumber(lead.p50Ms),
      p90Ms: toNullableFiniteNumber(lead.p90Ms),
      minMs: toNullableFiniteNumber(lead.minMs),
      maxMs: toNullableFiniteNumber(lead.maxMs),
    }),
    workflowSkipRepeat: Object.freeze({
      totalRuns: toFiniteNumber(skip.totalRuns),
      skippedRuns: toFiniteNumber(skip.skippedRuns),
      skipRate: toFiniteNumber(skip.skipRate),
      repeatRuns: toFiniteNumber(skip.repeatRuns),
      repeatRate: toFiniteNumber(skip.repeatRate),
    }),
    prCiHoldChurn: Object.freeze({
      totalPrs: toFiniteNumber(churn.totalPrs),
      ciHoldEvents: toFiniteNumber(churn.ciHoldEvents),
      rechecksAfterHold: toFiniteNumber(churn.rechecksAfterHold),
      churnRate: toFiniteNumber(churn.churnRate),
    }),
    mergeQueue: Object.freeze({
      enqueuedCount: toFiniteNumber(mq.enqueuedCount),
      evictedCount: toFiniteNumber(mq.evictedCount),
      evictionRate: toFiniteNumber(mq.evictionRate),
      residencyP50Ms: toNullableFiniteNumber(mq.residencyP50Ms),
      residencyP90Ms: toNullableFiniteNumber(mq.residencyP90Ms),
    }),
    concurrencySaturation: Object.freeze({
      samples: toFiniteNumber(conc.samples),
      maxActiveSlots: toFiniteNumber(conc.maxActiveSlots),
      maxConcurrent: toFiniteNumber(conc.maxConcurrent),
      avgUtilization: toFiniteNumber(conc.avgUtilization),
      saturatedCount: toFiniteNumber(conc.saturatedCount),
      saturationRate: toFiniteNumber(conc.saturationRate),
    }),
    tokenUsage: Object.freeze({
      totalInputTokens: toFiniteNumber(tok.totalInputTokens),
      totalOutputTokens: toFiniteNumber(tok.totalOutputTokens),
      totalCacheReadTokens: toFiniteNumber(tok.totalCacheReadTokens),
      peakLegTokens: toFiniteNumber(tok.peakLegTokens),
      peakRunTokens: toFiniteNumber(tok.peakRunTokens),
      totalCostUsd: toFiniteNumber(tok.totalCostUsd),
    }),
    autonomousMerge: Object.freeze(
      (() => {
        const totalMerges = toFiniteNumber(auto.totalMerges);
        const autonomousMerges = toFiniteNumber(auto.autonomousMerges);
        const humanAssistedMerges = toFiniteNumber(
          auto.humanAssistedMerges,
          Math.max(0, totalMerges - autonomousMerges),
        );
        const autonomousMergeShare = toFiniteNumber(auto.autonomousMergeShare);
        const laneEligibleMerges = toFiniteNumber(
          auto.laneEligibleMerges,
          totalMerges,
        );
        const laneEligibleAutonomousMerges = toFiniteNumber(
          auto.laneEligibleAutonomousMerges,
          autonomousMerges,
        );
        const laneEligibleManualMerges = toFiniteNumber(
          auto.laneEligibleManualMerges,
          Math.max(0, laneEligibleMerges - laneEligibleAutonomousMerges),
        );
        const humanAuthoredMerges = toFiniteNumber(
          auto.humanAuthoredMerges,
          Math.max(0, totalMerges - laneEligibleMerges),
        );
        const laneEligibleAutonomousMergeShare = toFiniteNumber(
          auto.laneEligibleAutonomousMergeShare,
          autonomousMergeShare,
        );
        return {
          totalMerges,
          autonomousMerges,
          humanAssistedMerges,
          autonomousMergeShare,
          laneEligibleMerges,
          laneEligibleAutonomousMerges,
          laneEligibleManualMerges,
          humanAuthoredMerges,
          laneEligibleAutonomousMergeShare,
        };
      })(),
    ),
    postMergeRevert: Object.freeze({
      totalMerges: toFiniteNumber(rev.totalMerges),
      revertedMerges: toFiniteNumber(rev.revertedMerges),
      revertRate: toFiniteNumber(rev.revertRate),
    }),
    perfBudget: Object.freeze({
      checksCount: toFiniteNumber(perf.checksCount),
      budgetBreaches: toFiniteNumber(perf.budgetBreaches),
      maxDurationMs: toNullableFiniteNumber(perf.maxDurationMs),
      p95DurationMs: toNullableFiniteNumber(perf.p95DurationMs),
      budgetMs: toFiniteNumber(perf.budgetMs, 300_000),
    }),
  });
}

export function sanitizeFleetStatus(
  raw: FleetStatusReport,
  fallbackObservedAt: string,
): FleetStatusReport {
  const r = asRecord(raw);
  const sum = asRecord(r.summary);
  const rawRepos = Array.isArray(r.repositories) ? r.repositories : [];

  const repositories: readonly RepoFleetStatus[] = Object.freeze(
    rawRepos.map((entry) => {
      const repo = asRecord(entry);
      return Object.freeze({
        repository: toStr(repo.repository, "unknown"),
        observedAt: toStr(repo.observedAt, fallbackObservedAt),
        prCount: toFiniteNumber(repo.prCount),
        readyCount: toFiniteNumber(repo.readyCount),
        waitingCount: toFiniteNumber(repo.waitingCount),
        blockedCount: toFiniteNumber(repo.blockedCount),
        frontierPr: toNullableFiniteNumber(repo.frontierPr),
        ciRegressions: toFiniteNumberArray(repo.ciRegressions),
        ownerGatePendingPrs: toFiniteNumberArray(repo.ownerGatePendingPrs),
        openReadyIssues: toFiniteNumber(repo.openReadyIssues),
        activeWipSlots: toFiniteNumber(repo.activeWipSlots),
        maxConcurrent: toFiniteNumber(repo.maxConcurrent),
        ...(toNullableFiniteNumber(repo.oldestPrAgeMs) !== null
          ? { oldestPrAgeMs: toNullableFiniteNumber(repo.oldestPrAgeMs) }
          : {}),
        ...(toFiniteNumber(repo.stalePrCount) > 0
          ? { stalePrCount: toFiniteNumber(repo.stalePrCount) }
          : {}),
        verdicts: Array.isArray(repo.verdicts) ? repo.verdicts : [],
      });
    }),
  );

  return Object.freeze({
    schemaVersion: 1 as const,
    observedAt: toStr(r.observedAt, fallbackObservedAt) || fallbackObservedAt,
    summary: Object.freeze({
      repoCount: toFiniteNumber(sum.repoCount, repositories.length),
      totalPrs: toFiniteNumber(sum.totalPrs),
      readyPrs: toFiniteNumber(sum.readyPrs),
      waitingPrs: toFiniteNumber(sum.waitingPrs),
      blockedPrs: toFiniteNumber(sum.blockedPrs),
      ciRegressions: toFiniteNumber(sum.ciRegressions),
      ownerGatePendingPrs: toFiniteNumber(sum.ownerGatePendingPrs),
    }),
    repositories,
  });
}

const VALID_SEVERITIES = new Set<BottleneckFinding["severity"]>([
  "high",
  "medium",
  "low",
]);

function sanitizePerfOffenders(
  raw: unknown,
): readonly PerfBudgetOffender[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PerfBudgetOffender[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    const durationMs = toNullableFiniteNumber(rec.durationMs);
    if (durationMs === null || durationMs < 0) continue;
    const url =
      typeof rec.url === "string" && rec.url.trim() !== ""
        ? rec.url.trim()
        : undefined;
    out.push(
      Object.freeze({
        job: toStr(rec.job, "unknown-check") || "unknown-check",
        repository: toStr(rec.repository, "unknown") || "unknown",
        durationMs,
        ...(url !== undefined ? { url } : {}),
      }),
    );
  }
  return Object.freeze(out);
}

export function sanitizeBottlenecksReport(
  raw: BottlenecksReport,
  fallbackObservedAt: string,
): BottlenecksReport {
  const r = asRecord(raw);
  const rawItems = Array.isArray(r.bottlenecks) ? r.bottlenecks : [];
  const bottlenecks = Object.freeze(
    rawItems.map((entry) => {
      const item = asRecord(entry);
      const sev = VALID_SEVERITIES.has(
        item.severity as BottleneckFinding["severity"],
      )
        ? (item.severity as BottleneckFinding["severity"])
        : "low";
      const repoStr =
        typeof item.repository === "string" ? item.repository : undefined;
      const metricStr =
        typeof item.metric === "string" ? item.metric : undefined;
      const thresholdNum = toNullableFiniteNumber(item.threshold);
      const topOffenders = sanitizePerfOffenders(item.topOffenders);
      return Object.freeze({
        id: toStr(item.id, "finding"),
        category: toStr(
          item.category,
          "pr-blocker",
        ) as BottleneckFinding["category"],
        severity: sev,
        summary: toStr(item.summary),
        metricValue: toFiniteNumber(item.metricValue),
        ...(repoStr !== undefined ? { repository: repoStr } : {}),
        ...(metricStr !== undefined ? { metric: metricStr } : {}),
        ...(thresholdNum !== null ? { threshold: thresholdNum } : {}),
        ...(topOffenders !== undefined ? { topOffenders } : {}),
      });
    }),
  );

  const mainRedDurationMs = toNullableFiniteNumber(r.mainRedDurationMs);
  const mainRedByRepo = sanitizeMainRedByRepo(r.mainRedByRepo);
  const runnerQueueWait = sanitizeRunnerQueueWait(r.runnerQueueWait);

  return Object.freeze({
    schemaVersion: 1 as const,
    observedAt: toStr(r.observedAt, fallbackObservedAt) || fallbackObservedAt,
    kpiRollup: sanitizeKpiRollup(raw.kpiRollup, fallbackObservedAt),
    bottlenecks,
    ...(mainRedDurationMs !== null && mainRedDurationMs >= 0
      ? { mainRedDurationMs }
      : r.mainRedDurationMs === null
        ? { mainRedDurationMs: null }
        : {}),
    ...(Array.isArray(r.mainRedByRepo) ? { mainRedByRepo } : {}),
    ...(runnerQueueWait !== undefined ? { runnerQueueWait } : {}),
  });
}

export function sanitizeTraceReport(
  raw: TraceQueryReport,
  fallbackObservedAt: string,
): TraceQueryReport {
  const r = asRecord(raw);
  const rawTraces = Array.isArray(r.traces) ? r.traces : [];
  const traces = Object.freeze(
    rawTraces.map((entry) => {
      const tr = asRecord(entry);
      const rawSpans = Array.isArray(tr.spans) ? tr.spans : [];
      const spans = Object.freeze(
        rawSpans.map((spEntry) => {
          const sp = asRecord(spEntry);
          return Object.freeze({
            spanId: toStr(sp.spanId),
            parentSpanId:
              typeof sp.parentSpanId === "string" ? sp.parentSpanId : null,
            name: toStr(sp.name, "span"),
            stage: toStr(sp.stage),
            lane: toStr(sp.lane),
            status: toStr(sp.status, "unknown"),
            durationMs: toNullableFiniteNumber(sp.durationMs),
            recordedAt: toStr(sp.recordedAt),
            ...(typeof sp.entityKind === "string"
              ? { entityKind: sp.entityKind }
              : {}),
            ...(typeof sp.entityId === "string"
              ? { entityId: sp.entityId }
              : {}),
          });
        }),
      );
      return Object.freeze({
        traceId: toStr(tr.traceId),
        entityKind: typeof tr.entityKind === "string" ? tr.entityKind : null,
        entityId: typeof tr.entityId === "string" ? tr.entityId : null,
        spanCount: toFiniteNumber(tr.spanCount, spans.length),
        spans,
      });
    }),
  );

  return Object.freeze({
    schemaVersion: 1 as const,
    observedAt: toStr(r.observedAt, fallbackObservedAt) || fallbackObservedAt,
    traces,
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
        branch: toStr(wt.branch),
        headSha: toStr(wt.headSha),
        dirty: wt.dirty === true,
        detached: wt.detached === true,
        locked: wt.locked === true,
        stale: wt.stale === true,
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
