/**
 * Per-cycle aggregation for `slices/daemon`: fleet status, default-branch red time,
 * bottlenecks, traces, and the bounded KPI rollup history.
 */

import type { KpiRollup } from "@melodic-software/factory-core";
import type { RepoSnapshotInput } from "../../shared/types.ts";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import { computeMainRedBreakdown } from "./main-branch-red.ts";

const MAX_HISTORY_ROLLUPS = 24;

export interface CycleReportsInput {
  readonly snapshots: RepoSnapshotInput[];
  readonly records: Parameters<typeof computeMainRedBreakdown>[0];
  readonly observedAt: string;
  readonly history: readonly KpiRollup[];
  readonly perfBudgetMs?: number;
}

/** Build the empty reports a daemon publishes before its first cycle completes. */
export function buildInitialReports(observedAt: string, perfBudgetMs?: number) {
  return {
    status: computeFleetStatus([], { observedAt }),
    bottlenecks: analyzeBottlenecks({
      observedAt,
      ...(perfBudgetMs !== undefined ? { perfBudgetMs } : {}),
    }),
    traces: queryTraces([], { observedAt }),
  };
}

/** Build every report one completed collection cycle publishes. */
export function buildCycleReports(input: CycleReportsInput) {
  const { snapshots, records, observedAt } = input;
  const mainRed = computeMainRedBreakdown(records, observedAt);
  const bottlenecks = analyzeBottlenecks({
    events: records,
    repoSnapshots: snapshots,
    observedAt,
    mainRedDurationMs: mainRed.mainRedDurationMs,
    mainRedByRepo: mainRed.mainRedByRepo,
    ...(input.perfBudgetMs !== undefined
      ? { perfBudgetMs: input.perfBudgetMs }
      : {}),
  });
  return {
    status: computeFleetStatus(snapshots, { observedAt }),
    mainRed,
    bottlenecks,
    traces: queryTraces(records, { observedAt }),
    history: Object.freeze(
      [...input.history, bottlenecks.kpiRollup].slice(-MAX_HISTORY_ROLLUPS),
    ),
  };
}
