/**
 * XSS-safe HTML dashboard renderer facade for `factory-monitor` loopback Web UI.
 * Delegates to the pure dashboard slice for live views and static reports.
 */

import type { KpiRollup } from "@melodic-software/factory-core";
import type {
  BottlenecksReport,
  CollectorMetadata,
  FactoryDashboardOptions,
  FleetStatusReport,
  RateLimitBudgetState,
  RepoConventionSummary,
  RepoMainRedBreakdown,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import {
  buildDashboardViewModel,
  escapeHtml,
  renderFactoryDashboardHtml,
  renderMonitor,
} from "../dashboard/index.mjs";

export { buildDashboardViewModel, escapeHtml, renderFactoryDashboardHtml };

export interface DashboardRenderData {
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

/**
 * Render the read-only repository automation monitor HTML dashboard.
 */
export function renderDashboardHtml(
  data: DashboardRenderData,
  options: FactoryDashboardOptions = {},
  params = new URLSearchParams(),
): string {
  return renderMonitor(
    buildDashboardViewModel(data, {
      title: "Repository automation",
      ...options,
    }),
    params,
  );
}
