# `telemetry-analysis`

Zero-I/O DORA delivery, rework, cost, and duration KPI rollup capability.

## Exports

- `computeDoraMetrics`, `computeReworkMetrics`, `computeKpiRollup`: pure rollup math over run telemetry samples (JSONL persistence lives in `#shared/runtime/index.ts`).
- `formatKpiRollupNdjson` & `renderKpiRollupMarkdown`: pure NDJSON and Markdown summary formatters.
