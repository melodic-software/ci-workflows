# `work-implementation`

Zero-I/O CONWIP slot allocation and sanitized work-context assembly capability.

## Exports

- `claimNextSlotId`: pure non-mutating CQS slot claimer returning the claimed slot and new `ReadonlySet`.
- `classifyOpenPullRequestsForWip`, `getWipCandidateSkipReason`, `allocateWipSlots`: enforces CONWIP `highWater` slot limits across candidates.
- `parseLatestWorkFailureMarker` & `buildWorkContextBundle`: dual-reads `<!-- automation-work-implementation -->` / `<!-- factory-work-* -->` markers and strips untrusted comments.
