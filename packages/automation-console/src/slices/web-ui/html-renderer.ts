/**
 * XSS-safe HTML dashboard renderer facade for `automation-console` loopback Web UI.
 * Delegates to the pure dashboard slice for live views and static reports.
 */

import type { KpiRollup } from "../../shared/kpi-types.ts";
import type {
  AutomationDashboardOptions,
  BottlenecksReport,
  CollectorMetadata,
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
  renderAutomationDashboardHtml,
  renderMonitor,
} from "../dashboard/index.ts";

export { buildDashboardViewModel, escapeHtml, renderAutomationDashboardHtml };
export type RenderMonitorExtras = NonNullable<
  Parameters<typeof renderMonitor>[2]
>;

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
  options: AutomationDashboardOptions = {},
  params = new URLSearchParams(),
  extras: RenderMonitorExtras = {},
): string {
  return renderMonitor(
    buildDashboardViewModel(data, {
      title: "Repository automation",
      ...options,
    }),
    params,
    extras,
  );
}
