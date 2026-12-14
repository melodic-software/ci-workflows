# `work-admission`

Zero-I/O deterministic Work Admission FSM and CONWIP replenishment evaluator.

## Exports

- `evaluateWorkAdmission`: pure deterministic admission FSM enforcing CONWIP ceilings, priority and dependency ordering, single-owner claim uniqueness, human hold/cooldown gates, target/scope filtering, and idempotent re-runs (`ADMISSION_REASON_CODES`, `WORK_ADMISSION_STATES`).
- `evaluateConwipReplenishment`: checks `workAdmission.{lowWater, highWater, bypassTags}` to calculate target refill batch counts.
- `aggregateBufferedFindings`: legacy finding deduplicator preserved for existing callers.
