/**
 * XSS-safe HTML dashboard renderer facade for `factory-monitor` loopback Web UI.
 * Delegates to the pure `dashboard` vertical slice so live Web UI and static HTML exports share one renderer.
 */

import type { KpiRollup } from "@melodic-software/factory-core";
import type {
  BottlenecksReport,
  FactoryDashboardOptions,
  FleetStatusReport,
  RateLimitBudgetState,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import { escapeHtml, renderFactoryDashboardHtml } from "../dashboard/index.mjs";

export { escapeHtml, renderFactoryDashboardHtml };

export interface DashboardRenderData {
  readonly status: FleetStatusReport;
  readonly bottlenecks: BottlenecksReport;
  readonly traces: TraceQueryReport;
  readonly worktrees?: WorktreeAuditReport | null;
  readonly budget?: RateLimitBudgetState | null;
  readonly history?: readonly KpiRollup[];
}

/**
 * Render the read-only factory monitor HTML dashboard.
 */
export function renderDashboardHtml(
  data: DashboardRenderData,
  options: FactoryDashboardOptions = {},
): string {
  return renderFactoryDashboardHtml(data, {
    title: "Factory Monitor (Read-Only)",
    ...options,
  });
}
