# Observability Slice

Structured outputs and telemetry for factory lanes:

- `step-summary-renderer.mjs`: `$GITHUB_STEP_SUMMARY` Markdown tables without workflow annotations as IPC.
- `ndjson-renderer.mjs`: Schema-versioned NDJSON verdict stream + `--pretty` Markdown output.
- `otel-telemetry.mjs`: W3C `traceparent` validation/propagation, deterministic trace context, `lane-outcome` JSONL events, and redacted OTLP spans with `cicd.*` and `gen_ai.*` attributes.
- `kpi-rollup.mjs`: Low-cardinality Master Plan v3 §4 KPI rollups and `$0` JSONL persistence.
- `otlp-exporter.mjs`: Optional fail-open `OTEL_EXPORTER_OTLP_ENDPOINT` OTLP/HTTP JSON exporter with strict URL validation.
