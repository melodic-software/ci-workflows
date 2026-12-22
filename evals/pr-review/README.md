# PR Review & Merge-Risk Outcome Eval Suite

Co-located empirical outcome eval corpus gating the `policy-cascade` self-edit check and the `merge-risk-classifier` gate against simulated classifier verdicts. It does not run the review prompts.

## Corpus Categories

- `fixtures/revert-cases.json`: Sanitized fixtures derived from audited historical true reverts and red-`main` culprits (expected positive detections).
- `fixtures/silent-revert-cases.json`: Sanitized fixtures derived from recorded silent-revert incidents (expected positive detections).
- `fixtures/clean-controls.json`: Verified-clean negative controls including filename-keyword traps (`quota`, `iac`, `runner`) to enforce high precision alongside recall.

## Usage

```bash
node evals/pr-review/evaluate.mjs --out-dir .work/eval-out
```

Emits:

- `eval-summary.v1.json`: Machine-readable recall, precision, F1, category breakdown, and `baselinePass`.
- `otel-evals.jsonl`: Standard OTLP JSONL span (`automation.stage="eval-review-pipeline"`, `automation.capability="evals"`).
