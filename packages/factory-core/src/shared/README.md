# Shared Primitives

Strictly minimal, cycle-free shared primitives imported by vertical slices:

- `ir/pipeline-ir.mjs`: Frozen `CheckRunIR`, `ReviewThreadIR`, and `PrSnapshotIR` constructors.
- `result.ts`: Closed `FAILURE_CLASSES` and `ok`/`err` `Result` constructors.
- `github-reader.mjs`: Fail-closed GitHub snapshot parser, owner-gate isolator, and review-decision normalizer.
- `github-pagination.mjs`: Pagination helpers for `pulls/{n}/files` (`3,000`-file cap) and `pulls/{n}/commits` (`>250` cursor fallback).
- `retry.mjs`: Bounded retry helper (`max_retries: 3`) keyed to `x-ratelimit-reset` and `retry-after`.
- `pr-template.ts`: Pure PR template section parser, fallback resolver, and dynamic PR body normalizer.
- `types.ts` / `policy-types.ts` / `types.compile.ts`: Shared TypeScript contracts and `@ts-expect-error` negative compile proofs.

Boundary invariant: modules in `shared/` never import from `slices/`.
