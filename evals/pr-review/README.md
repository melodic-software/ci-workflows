# PR Review & Merge-Risk Outcome Eval Suite

Co-located empirical outcome eval corpus gating the `policy-cascade` self-edit check and the `merge-risk-classifier` gate against either simulated fixture verdicts (`deterministic` mode) or recorded live classifier verdicts (`live` mode).

## Architecture

- `verdict-provider.mjs`: Capability port (`resolveVerdict(item)`) with `createDeterministicFixtureProvider()` and `createRecordedVerdictProvider()` (JSON map, JSON array, or JSONL input).
- `metrics.mjs`: Pure zero-I/O confusion matrix, recall/precision/F1, regex-only false-positive comparison, and threshold evaluator.
- `evaluate.mjs`: Thin CLI and orchestrator wiring schema-validated fixtures, verdict provider, metrics, and OTel/JSON summary emission.

## Corpus Categories

- `fixtures/revert-cases.json`: Sanitized fixtures derived from audited historical true reverts and red-`main` culprits (expected positive detections).
- `fixtures/silent-revert-cases.json`: Sanitized fixtures derived from recorded silent-revert incidents (expected positive detections).
- `fixtures/clean-controls.json`: Verified-clean negative controls including filename-keyword traps (`quota`, `iac`, `runner`) to enforce high precision alongside recall.

## Usage

```bash
node evals/pr-review/evaluate.mjs --out-dir .work/eval-out
node evals/pr-review/evaluate.mjs --mode live --verdicts-file path/to/verdicts.jsonl --out-dir .work/eval-out
```

Emits:

- `eval-summary.v1.json`: Machine-readable recall, precision, F1, category breakdown, and `baselinePass`.
- `otel-evals.jsonl`: Standard OTLP JSONL span (`automation.stage="eval-review-pipeline"`, `automation.capability="evals"`).
