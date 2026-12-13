# `work-admission`

Zero-I/O CONWIP replenishment evaluator and deferred findings buffer aggregator.

## Exports

- `evaluateConwipReplenishment`: checks `workAdmission.{lowWater, highWater, bypassTags}` to calculate target refill batch counts.
- `aggregateBufferedFindings`: deduplicates findings by content fingerprint and suppresses entries matched in `ScopeKnowledgeBase`.
