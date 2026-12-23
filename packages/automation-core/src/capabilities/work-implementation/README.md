# `work-implementation`

Zero-I/O CONWIP slot allocation and work result comment capability.

## Exports

- `claimNextSlotId`: pure non-mutating CQS slot claimer returning the claimed slot and new `ReadonlySet`.
- `classifyOpenPullRequestsForWip`, `getWipCandidateSkipReason`, `allocateWipSlots`: enforces CONWIP `highWater` slot limits across candidates.
