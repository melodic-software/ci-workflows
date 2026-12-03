# Observability Slice

Structured outputs and telemetry for factory lanes:

- `step-summary-renderer.mjs`: `$GITHUB_STEP_SUMMARY` Markdown tables without workflow annotations as IPC.
- `ndjson-renderer.mjs`: Schema-versioned NDJSON verdict stream + `--pretty` Markdown output.
- `otel-telemetry.mjs`: Deterministic W3C `traceparent` context and redacted OTLP spans with `cicd.*` and `gen_ai.*` semantic attributes.
