/**
 * Value-comparing render cache for `dashboard-server.ts` so unchanged snapshots reuse rendered HTML/JSON.
 */

import type { KpiRollup } from "../../shared/kpi-types.ts";
import type {
  BottlenecksReport,
  CollectorMetadata,
  FleetStatusReport,
  RateLimitBudgetState,
  RepoConventionSummary,
  RepoMainRedBreakdown,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";

export interface DashboardSnapshot {
  readonly status: FleetStatusReport;
  readonly bottlenecks: BottlenecksReport;
  readonly traces: TraceQueryReport;
  readonly worktrees?: WorktreeAuditReport | null;
  readonly budget?: RateLimitBudgetState | null;
  readonly history?: readonly KpiRollup[];
  readonly repoConventions?: readonly RepoConventionSummary[];
  readonly collector?: CollectorMetadata | null;
  readonly mainRedDurationMs?: number | null;
  readonly mainRedByRepo?: readonly RepoMainRedBreakdown[];
}

export interface CachedRenderState {
  readonly status: FleetStatusReport;
  readonly bottlenecks: BottlenecksReport;
  readonly traces: TraceQueryReport;
  readonly worktrees: WorktreeAuditReport | null | undefined;
  readonly budget: RateLimitBudgetState | null | undefined;
  readonly repoConventions: readonly RepoConventionSummary[] | undefined;
  readonly collectorKey: string | undefined;
  readonly history: DashboardSnapshot["history"];
  readonly mainRedDurationMs: number | null | undefined;
  readonly mainRedByRepo: readonly RepoMainRedBreakdown[] | undefined;
  html?: string;
  stateJson?: string;
  bottlenecksJson?: string;
}

function isSameBudget(
  a: RateLimitBudgetState | null | undefined,
  b: RateLimitBudgetState | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.requestsSent === b.requestsSent &&
    a.notModifiedHits === b.notModifiedHits &&
    a.remaining === b.remaining &&
    a.limit === b.limit &&
    a.resetAtIso === b.resetAtIso &&
    a.peakUtilizationRatio === b.peakUtilizationRatio
  );
}

export function createSnapshotRenderCache() {
  let renderCache: CachedRenderState | null = null;
  return (snap: DashboardSnapshot): CachedRenderState => {
    const collectorKey = JSON.stringify(snap.collector);
    const history: DashboardSnapshot["history"] =
      Object.getOwnPropertyDescriptor(snap, "history")?.value;
    if (
      renderCache &&
      renderCache.status === snap.status &&
      renderCache.bottlenecks === snap.bottlenecks &&
      renderCache.traces === snap.traces &&
      renderCache.worktrees === snap.worktrees &&
      isSameBudget(renderCache.budget, snap.budget) &&
      renderCache.repoConventions === snap.repoConventions &&
      renderCache.history === history &&
      renderCache.collectorKey === collectorKey &&
      renderCache.mainRedDurationMs === snap.mainRedDurationMs &&
      renderCache.mainRedByRepo === snap.mainRedByRepo
    ) {
      return renderCache;
    }
    renderCache = {
      status: snap.status,
      bottlenecks: snap.bottlenecks,
      traces: snap.traces,
      worktrees: snap.worktrees,
      budget: snap.budget,
      repoConventions: snap.repoConventions,
      collectorKey,
      history,
      mainRedDurationMs: snap.mainRedDurationMs,
      mainRedByRepo: snap.mainRedByRepo,
    };
    return renderCache;
  };
}
