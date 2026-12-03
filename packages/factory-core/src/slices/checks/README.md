# Checks Slice

Pure check-outcome orchestration and structured `$GITHUB_STEP_SUMMARY` reporting for `factory-checks.yml`.

- `DEFAULT_PARALLEL_CHECK_IDS`: The 12 read-only linters executed concurrently after `comment_lint`.
- `evaluateChecksOutcome`: Joins per-check outcomes fail-closed into a `StageReport` and Markdown summary.
