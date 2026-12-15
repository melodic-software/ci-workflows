/**
 * Pure dashboard input normalization, formatters, and view-model builder.
 * Zero I/O. Reuses canonical `automation-console` reports and local KPI rollups.
 */

import type {
  ComputedKpiRollup,
  KpiRollup,
  KpiWasteSummary,
} from "../../shared/kpi-types.ts";
import type {
  AutomationDashboardInput,
  AutomationDashboardOptions,
  AutomationDashboardSnapshotInput,
  BottlenecksReport,
  CollectionStatus,
  CollectorMetadata,
  DashboardTheme,
  DodKpiItem,
  DodScorecard,
  DodStatus,
  FleetStatusReport,
  RateLimitBudgetState,
  RepoConventionSummary,
  RepoMainRedBreakdown,
  SpendBreakdownSummary,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import { buildDodScorecard } from "./dod-scorecard.ts";
import {
  formatCompactCount,
  formatDurationMs,
  formatPercent,
  type KpiCardViewModel,
  type MetricTone,
  type NormalizedDashboardSnapshot,
  type ValidationCheckItem,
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
  sanitizeCollectorMetadata,
  sanitizeMainRedByRepo,
  sanitizeRepoConventions,
} from "./sanitize-conventions.ts";
import { buildSanitizedSpendBreakdown } from "./sanitize-spend.ts";
import {
  type StageMetricsSummary,
  summarizeLifecycleStages,
} from "./stage-taxonomy.ts";
import { buildValidationChecks } from "./validation-checks.ts";

export type {
  AutomationDashboardInput,
  AutomationDashboardOptions,
  AutomationDashboardSnapshotInput,
  DashboardTheme,
  DodKpiItem,
  DodScorecard,
  DodStatus,
  KpiCardViewModel,
  MetricTone,
  NormalizedDashboardSnapshot,
  ValidationCheckItem,
};
export {
  buildDodScorecard,
  formatCompactCount,
  formatDurationMs,
  formatPercent,
};

export interface DashboardViewModel {
  readonly schemaVersion: 1;
  readonly title: string;
  readonly subtitle: string;
  readonly theme: DashboardTheme;
  readonly observedAt: string;
  readonly overallTone: MetricTone;
  readonly overallLabel: string;
  readonly refreshIntervalSec: number | null;
  readonly apiStateUrl: string | null;
  /** Live collection state; `null` for offline snapshots and static exports. */
  readonly collection: CollectionStatus | null;
  readonly snapshot: NormalizedDashboardSnapshot;
  readonly stages: readonly StageMetricsSummary[];
  readonly dodScorecard: DodScorecard;
  readonly kpiCards: readonly KpiCardViewModel[];
  readonly validationChecks: readonly ValidationCheckItem[];
  readonly repoConventions: readonly RepoConventionSummary[];
  readonly spendBreakdown: SpendBreakdownSummary;
  readonly wasteSummary: KpiWasteSummary;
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
 * Normalize full or partial automation-console snapshots, KPI rollups, or reports into one canonical structure.
 */
export function normalizeDashboardSnapshot(
  input: AutomationDashboardInput,
  options: AutomationDashboardOptions = {},
): NormalizedDashboardSnapshot {
  const fallbackNow = options.generatedAt ?? new Date().toISOString();

  let status: FleetStatusReport | undefined;
  let bottlenecks: BottlenecksReport | undefined;
  let traces: TraceQueryReport | undefined;
  let worktrees: WorktreeAuditReport | null = null;
  let budget: RateLimitBudgetState | null = null;
  let history: readonly KpiRollup[] = [];
  let repoConventions: readonly RepoConventionSummary[] = [];
  let collector: CollectorMetadata | null = null;
  let mainRedDurationMs: number | null = null;
  let mainRedByRepo: readonly RepoMainRedBreakdown[] = Object.freeze([]);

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
      const snap = input as AutomationDashboardSnapshotInput;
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
      if (Array.isArray(snap.repoConventions)) {
        repoConventions = snap.repoConventions;
      }
      if (isRecord(snap.collector)) {
        collector = snap.collector as CollectorMetadata;
      }
      if (
        typeof snap.mainRedDurationMs === "number" &&
        Number.isFinite(snap.mainRedDurationMs) &&
        snap.mainRedDurationMs >= 0
      ) {
        mainRedDurationMs = snap.mainRedDurationMs;
      }
      if (Array.isArray(snap.mainRedByRepo)) {
        mainRedByRepo = sanitizeMainRedByRepo(snap.mainRedByRepo);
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
  const resolvedConventions = sanitizeRepoConventions(repoConventions);
  const resolvedCollector = collector
    ? sanitizeCollectorMetadata(collector)
    : null;

  const resolvedMainRedDurationMs =
    mainRedDurationMs !== null
      ? mainRedDurationMs
      : typeof resolvedBottlenecks.mainRedDurationMs === "number"
        ? resolvedBottlenecks.mainRedDurationMs
        : null;
  const resolvedMainRedByRepo =
    mainRedByRepo.length > 0
      ? mainRedByRepo
      : sanitizeMainRedByRepo(resolvedBottlenecks.mainRedByRepo);

  return Object.freeze({
    observedAt,
    status: resolvedStatus,
    bottlenecks: resolvedBottlenecks,
    traces: resolvedTraces,
    worktrees: resolvedWorktrees,
    budget: resolvedBudget,
    history: Object.freeze([...resolvedHistory]),
    repoConventions: resolvedConventions,
    collector: resolvedCollector,
    mainRedDurationMs: resolvedMainRedDurationMs,
    mainRedByRepo: resolvedMainRedByRepo,
  });
}

/**
 * Build the complete deterministic view model for the self-contained HTML dashboard and `/api/state`.
 */
export function buildDashboardViewModel(
  input: AutomationDashboardInput,
  options: AutomationDashboardOptions = {},
): DashboardViewModel {
  const snapshot = normalizeDashboardSnapshot(input, options);
  const stages = summarizeLifecycleStages(
    snapshot.traces,
    snapshot.status,
    snapshot.bottlenecks.kpiRollup,
    snapshot.repoConventions,
  );
  const dodScorecard = buildDodScorecard(snapshot, stages);
  const kpiCards = buildKpiCards(snapshot);
  const validationChecks = buildValidationChecks(snapshot);

  const hasHigh =
    snapshot.bottlenecks.bottlenecks.some((b) => b.severity === "high") ||
    snapshot.status.summary.ciRegressions > 0 ||
    stages.some((s) => s.tone === "danger") ||
    validationChecks.some((c) => c.status === "fail");
  const hasWarn =
    snapshot.status.repositories.some((r) => r.stale || r.gaps?.length) ||
    snapshot.bottlenecks.bottlenecks.some((b) => b.severity === "medium") ||
    snapshot.status.summary.blockedPrs > 0 ||
    stages.some((s) => s.tone === "warn") ||
    validationChecks.some((c) => c.status === "warn");
  const hasAnyActivity =
    snapshot.status.summary.repoCount > 0 ||
    snapshot.repoConventions.length > 0 ||
    snapshot.traces.traces.length > 0 ||
    snapshot.bottlenecks.kpiRollup.workflowSkipRepeat.totalRuns > 0 ||
    snapshot.bottlenecks.kpiRollup.e2eLeadTime.count > 0 ||
    snapshot.bottlenecks.kpiRollup.autonomousMerge.totalMerges > 0;

  const isInitializing =
    snapshot.collector !== null &&
    snapshot.collector.discoveryMode !== "offline" &&
    (snapshot.collector.cycleCount ?? 0) === 0;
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
        : isInitializing
          ? "Initializing cycle #1..."
          : "Idle / Empty";

  const refreshIntervalSec =
    typeof options.refreshIntervalSec === "number" &&
    Number.isFinite(options.refreshIntervalSec) &&
    options.refreshIntervalSec >= 1
      ? Math.round(options.refreshIntervalSec)
      : null;

  const sanitizedRollup = sanitizeKpiRollup(
    snapshot.bottlenecks.kpiRollup,
    snapshot.observedAt,
  ) as ComputedKpiRollup;
  const spendBreakdown =
    snapshot.bottlenecks.spendBreakdown ??
    buildSanitizedSpendBreakdown(sanitizedRollup);
  const wasteSummary =
    snapshot.bottlenecks.wasteSummary ?? sanitizedRollup.wasteSummary;

  return Object.freeze({
    schemaVersion: 1 as const,
    title: options.title ?? "Repository automation",
    subtitle: options.subtitle ?? "Read-only repository activity and checks",
    theme: options.theme ?? "auto",
    observedAt: snapshot.observedAt,
    overallTone,
    overallLabel,
    refreshIntervalSec,
    apiStateUrl: options.apiStateUrl ?? null,
    collection: snapshot.collector?.collection ?? null,
    snapshot,
    stages,
    dodScorecard,
    kpiCards,
    validationChecks,
    repoConventions: snapshot.repoConventions,
    spendBreakdown,
    wasteSummary,
  });
}
