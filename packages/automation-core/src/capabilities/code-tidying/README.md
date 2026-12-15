# `code-tidying`

Zero-I/O Loop 3 dead-code classifier, repository-agnostic tidying target planner, D8 advisory duplicate/clone sensor, and result evaluator.

## Exports

- `detectAdvisoryClones` & `isCloneScanEligiblePath`: D8 deterministic normalized-token duplication detector calibrated for `< 10%` false positives (strictly advisory, never blocks PRs).
- `planTidyTargets` & `evaluateTidyResult`: target-agnostic Loop 3 tidying planner with failure circuit breakers and `<=40`-line PR briefing / `<!-- automation-tidy-code -->` sticky card rendering.
- `classifyTidyCandidates`: partitions dead-code findings into `safeToDelete`, `manualReviewRequired`, and `protectedSkipped`.
