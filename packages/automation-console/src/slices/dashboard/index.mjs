export {
  buildDashboardViewModel,
  buildDodScorecard,
  formatCompactCount,
  formatDurationMs,
  formatPercent,
  normalizeDashboardSnapshot,
} from "./dashboard-model.ts";
export { escapeHtml, renderAutomationDashboardHtml } from "./html-renderer.ts";
export { renderMonitor } from "./monitor.ts";
export {
  AI_AUXILIARY_WORKFLOW_CATEGORIES,
  AUTOMATION_LIFECYCLE_STAGES,
  resolveAiWorkflowCategory,
  resolveLifecycleStageId,
  summarizeLifecycleStages,
} from "./stage-taxonomy.ts";
export {
  renderMeterBarSvg,
  renderSparklineSvg,
  renderStackedBarSvg,
  renderStagePipelineSvg,
} from "./svg-charts.ts";
export { buildValidationChecks } from "./validation-checks.ts";
