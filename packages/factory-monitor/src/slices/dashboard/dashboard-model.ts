/**
 * Pure dashboard input normalization, formatters, and view-model builder.
 * Zero I/O. Reuses canonical `factory-monitor` reports and `@melodic-software/factory-core` KPI rollups.
 */

import type { KpiRollup } from "@melodic-software/factory-core";
import type {
  BottlenecksReport,
  DashboardTheme,
  FactoryDashboardInput,
  FactoryDashboardOptions,
  FactoryDashboardSnapshotInput,
  FleetStatusReport,
  RateLimitBudgetState,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import {
  formatCompactCount,
  formatDurationMs,
  formatPercent,
  type KpiCardViewModel,
  type MetricTone,
  type NormalizedDashboardSnapshot,
} from "./formatters.ts";
import { buildKpiCards } from "./kpi-cards.ts";
import {
  sanitizeBottlenecksReport,
  sanitizeBudgetState,
  sanitizeFleetStatus,
  sanitizeKpiRollup,
  sanitizeTraceReport,
  sanitizeWorktreeReport,
} from "./sanitize.ts";
import {
  type StageMetricsSummary,
  summarizeLifecycleStages,
} from "./stage-taxonomy.ts";

export type {
  DashboardTheme,
  FactoryDashboardInput,
  FactoryDashboardOptions,
  FactoryDashboardSnapshotInput,
  KpiCardViewModel,
  MetricTone,
  NormalizedDashboardSnapshot,
};
export { formatCompactCount, formatDurationMs, formatPercent };

export interface DashboardViewModel {
  readonly title: string;
  readonly subtitle: string;
  readonly theme: DashboardTheme;
  readonly observedAt: string;
  readonly overallTone: MetricTone;
  readonly overallLabel: string;
  readonly snapshot: NormalizedDashboardSnapshot;
  readonly stages: readonly StageMetricsSummary[];
  readonly kpiCards: readonly KpiCardViewModel[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isKpiRollup(value: unknown): value is KpiRollup {
  return (
    isRecord(value) &&
    isRecord(value.e2eLeadTime) &&
    isRecord(value.autonomousMerge) &&
    isRecord(value.mergeQueue) &&
    isRecord(value.perfBudget)
  );
}

function isBottlenecksReport(value: unknown): value is BottlenecksReport {
  return (
    isRecord(value) &&
    isKpiRollup(value.kpiRollup) &&
    Array.isArray(value.bottlenecks)
  );
}

function isFleetStatusReport(value: unknown): value is FleetStatusReport {
  return (
    isRecord(value) &&
    isRecord(value.summary) &&
    Array.isArray(value.repositories)
  );
}

/**
 * Normalize full or partial factory-monitor snapshots, KPI rollups, or reports into one canonical structure.
 */
export function normalizeDashboardSnapshot(
  input: FactoryDashboardInput,
  options: FactoryDashboardOptions = {},
): NormalizedDashboardSnapshot {
  const fallbackNow = options.generatedAt ?? new Date().toISOString();

  let status: FleetStatusReport | undefined;
  let bottlenecks: BottlenecksReport | undefined;
  let traces: TraceQueryReport | undefined;
  let worktrees: WorktreeAuditReport | null = null;
  let budget: RateLimitBudgetState | null = null;
  let history: readonly KpiRollup[] = [];

  if (isRecord(input)) {
    if (input.kind === "kpi-rollup" && isKpiRollup(input.rollup)) {
      const rollup = input.rollup;
      bottlenecks = Object.freeze({
        schemaVersion: 1 as const,
        observedAt: rollup.generatedAt || fallbackNow,
        kpiRollup: rollup,
        bottlenecks: Object.freeze([]),
      });
    } else if (isKpiRollup(input)) {
      bottlenecks = Object.freeze({
        schemaVersion: 1 as const,
        observedAt: input.generatedAt || fallbackNow,
        kpiRollup: input,
        bottlenecks: Object.freeze([]),
      });
    } else if (isBottlenecksReport(input)) {
      bottlenecks = input;
    } else if (isFleetStatusReport(input)) {
      status = input;
    } else {
      const snap = input as FactoryDashboardSnapshotInput;
      if (isFleetStatusReport(snap.status)) status = snap.status;
      if (isBottlenecksReport(snap.bottlenecks)) {
        bottlenecks = snap.bottlenecks;
      } else if (isKpiRollup(snap.kpiRollup)) {
        bottlenecks = Object.freeze({
          schemaVersion: 1 as const,
          observedAt: snap.kpiRollup.generatedAt || fallbackNow,
          kpiRollup: snap.kpiRollup,
          bottlenecks: Object.freeze([]),
        });
      }
      if (isRecord(snap.traces) && Array.isArray(snap.traces.traces)) {
        traces = snap.traces as TraceQueryReport;
      }
      if (isRecord(snap.worktrees) && Array.isArray(snap.worktrees.entries)) {
        worktrees = snap.worktrees as WorktreeAuditReport;
      }
      if (
        isRecord(snap.budget) &&
        typeof snap.budget.requestsSent === "number"
      ) {
        budget = snap.budget as RateLimitBudgetState;
      }
      if (Array.isArray(snap.history)) {
        history = snap.history.filter(isKpiRollup);
      }
    }
  }

  const observedAt =
    options.generatedAt ??
    (typeof status?.observedAt === "string" && status.observedAt
      ? status.observedAt
      : undefined) ??
    (typeof bottlenecks?.observedAt === "string" && bottlenecks.observedAt
      ? bottlenecks.observedAt
      : undefined) ??
    (typeof traces?.observedAt === "string" && traces.observedAt
      ? traces.observedAt
      : undefined) ??
    fallbackNow;

  const resolvedStatus = status
    ? sanitizeFleetStatus(status, observedAt)
    : computeFleetStatus([], { observedAt });
  const resolvedBottlenecks = bottlenecks
    ? sanitizeBottlenecksReport(bottlenecks, observedAt)
    : analyzeBottlenecks({
        events: [],
        repoSnapshots: [],
        observedAt,
      });
  const resolvedTraces = traces
    ? sanitizeTraceReport(traces, observedAt)
    : queryTraces([], { observedAt });
  const resolvedWorktrees = worktrees
    ? sanitizeWorktreeReport(worktrees, observedAt)
    : null;
  const resolvedBudget = budget ? sanitizeBudgetState(budget) : null;
  const resolvedHistory =
    history.length > 0
      ? history.map((item) => sanitizeKpiRollup(item, observedAt))
      : [resolvedBottlenecks.kpiRollup];

  return Object.freeze({
    observedAt,
    status: resolvedStatus,
    bottlenecks: resolvedBottlenecks,
    traces: resolvedTraces,
    worktrees: resolvedWorktrees,
    budget: resolvedBudget,
    history: Object.freeze([...resolvedHistory]),
  });
}

/**
 * Build the complete deterministic view model for the self-contained HTML dashboard.
 */
export function buildDashboardViewModel(
  input: FactoryDashboardInput,
  options: FactoryDashboardOptions = {},
): DashboardViewModel {
  const snapshot = normalizeDashboardSnapshot(input, options);
  const stages = summarizeLifecycleStages(
    snapshot.traces,
    snapshot.status,
    snapshot.bottlenecks.kpiRollup,
  );
  const kpiCards = buildKpiCards(snapshot);

  const hasHigh =
    snapshot.bottlenecks.bottlenecks.some((b) => b.severity === "high") ||
    snapshot.status.summary.ciRegressions > 0 ||
    stages.some((s) => s.failureCount > 0);
  const hasWarn =
    snapshot.bottlenecks.bottlenecks.some((b) => b.severity === "medium") ||
    snapshot.status.summary.blockedPrs > 0 ||
    stages.some((s) => s.tone === "warn");
  const hasAnyActivity =
    snapshot.status.summary.repoCount > 0 ||
    snapshot.traces.traces.length > 0 ||
    snapshot.bottlenecks.kpiRollup.workflowSkipRepeat.totalRuns > 0 ||
    snapshot.bottlenecks.kpiRollup.e2eLeadTime.count > 0 ||
    snapshot.bottlenecks.kpiRollup.autonomousMerge.totalMerges > 0;

  const overallTone: MetricTone = hasHigh
    ? "danger"
    : hasWarn
      ? "warn"
      : hasAnyActivity
        ? "ok"
        : "neutral";
  const overallLabel = hasHigh
    ? "Action Needed"
    : hasWarn
      ? "Degraded"
      : hasAnyActivity
        ? "Healthy"
        : "Idle / Empty";

  return Object.freeze({
    title: options.title ?? "Factory Monitor Dashboard",
    subtitle:
      options.subtitle ??
      "Self-contained read-only telemetry and lifecycle dashboard",
    theme: options.theme ?? "auto",
    observedAt: snapshot.observedAt,
    overallTone,
    overallLabel,
    snapshot,
    stages,
    kpiCards,
  });
}
