# `telemetry-analysis`

Zero-I/O, Zero-LLM DORA delivery, rework, per-stage KPI, and deterministic `remediationKind` rollup capability.

## Exports

- `computeDoraMetrics`, `computeReworkMetrics`, `computeKpiRollup`: pure rollup math over run telemetry samples.
- `buildTelemetrySummaryV1`, `computePerStageKpis`, `classifyTelemetryRemediation`, `validateTelemetrySummaryV1`: immutable `telemetry-summary.v1.json` builder and deterministic threshold classifier aligned with `schemas/v1/telemetry-summary.schema.json`.
- `renderTelemetrySummaryReport`, `formatKpiRollupNdjson`, `renderKpiRollupMarkdown`: pure Markdown sticky-card and NDJSON formatters.
