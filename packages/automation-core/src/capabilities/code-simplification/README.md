# `code-simplification`

Zero-I/O periodic and targeted simplification cadence evaluator, target ranker, and structured result verifier.

## Exports

- `evaluateSimplifyCadence`: tracks `commit-count`, `merge-count`, `interval-hours`, and `pre-review` triggers.
- `selectSimplifyTargets`: orders and bounds simplification target files cleanly by complexity and diff delta.
- `evaluateSimplifyResult`: validates agent output against `simplify.schema.json` and renders concise `<=40`-line PR briefings and `<!-- automation-simplify-code -->` sticky comments.
