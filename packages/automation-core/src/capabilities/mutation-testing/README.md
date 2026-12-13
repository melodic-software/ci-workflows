# `mutation-testing`

Zero-I/O diff-scoped surviving-mutant report contract (explicitly omits numeric kill-rate `%` gates).

## Exports

- `buildDiffMutationSummaryReport`: isolates surviving mutants touching changed PR lines and omits unrequested `mutationMinKillRatePct` thresholds (`hasGateThreshold: false`).
- `formatDiffMutationMarkdown`: renders concise table diagnostics for surviving diff mutants.
