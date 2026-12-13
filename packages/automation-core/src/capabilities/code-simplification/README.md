# `code-simplification`

Zero-I/O periodic simplification cadence evaluator and target ranker.

## Exports

- `evaluateSimplifyCadence`: tracks `commit-count`, `merge-count`, `interval-hours`, and `pre-review` triggers.
- `selectSimplifyTargets`: orders and bounds simplification target files cleanly by complexity and diff delta.
