# `telemetry-analysis`

Zero-I/O, Zero-LLM DORA delivery, rework, per-stage KPI, and deterministic `remediationKind` rollup capability.

## Exports

- `computeDoraMetrics`, `computeReworkMetrics`, `computeKpiRollup`, `computeSemanticClassifierCalibration`: pure rollup math over run telemetry samples and Tricorder effective false-positive calibration for `semanticClassifier` axis verdicts paired with PR resolution outcomes.
- `buildTelemetrySummaryV1`, `computePerStageKpis`, `classifyTelemetryRemediation`, `validateTelemetrySummaryV1`: immutable `telemetry-summary.v1.json` builder and deterministic threshold classifier aligned with `schemas/v1/telemetry-summary.schema.json`.
- `renderTelemetrySummaryReport`, `formatKpiRollupNdjson`, `renderKpiRollupMarkdown`: pure Markdown sticky-card and NDJSON formatters.
