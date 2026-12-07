export {
  buildDashboardViewModel,
  buildDodScorecard,
  formatCompactCount,
  formatDurationMs,
  formatPercent,
  normalizeDashboardSnapshot,
} from "./dashboard-model.ts";
export { escapeHtml, renderFactoryDashboardHtml } from "./html-renderer.ts";
export {
  FACTORY_LIFECYCLE_STAGES,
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
