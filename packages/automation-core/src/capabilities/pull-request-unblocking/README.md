# `pull-request-unblocking`

Zero-I/O pull request unblock eligibility, D4 CI log elision, thread-resolution verification, and pure prompt builder capability.

## Exports

- `evaluateUnblockEligibility`: gates unblock runs on open/non-draft PRs, human-hold labels, owner gates, and attempt limits.
- `normalizeFailingChecks`: applies deterministic D4 `elideCiLog` compression to raw CI logs.
- `evaluateAutoResolvableThreads` & `validateResolvedThreads`: safeguards manual review threads against automated resolution.
- `buildUnblockPrompt` & `parseLatestUnblockMarker`: CQS-clean prompt builder (no file I/O) and `<!-- automation-unblock-pull-request -->` / `<!-- factory-unblock-status -->` dual-reader.
