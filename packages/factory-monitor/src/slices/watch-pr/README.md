# Watch-PR Slice

Pure deterministic PR stack frontier reducer built on `@factory/core`:

- Enforces tier-major blocker precedence (`conflicts -> threads -> ci -> merge-gate`).
- Isolates owner approval gates (`Code Review Gate` / `Owner Approval Gate`) from CI failures.
- Tracks `hadPreviousPassingCi` CI regressions and monotonic state transitions.
