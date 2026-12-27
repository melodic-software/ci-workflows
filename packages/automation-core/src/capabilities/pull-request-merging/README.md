# `pull-request-merging`

Zero-I/O Dependabot tiering, bot-thread triage, and auto-merge eligibility checks.

## Exports

- `classifyDependabotPr`: separates auto-mergeable patch/dev-minor bumps from `reviewOnlyDependencies`, major bumps, and protected paths.
- `triageBotThreads`: distinguishes outdated auto-resolvable bot threads from active bot and human review threads.
- `evaluateAutoMergeEligibility`: validates mergeability, review decisions, checks, unresolved threads, hold labels, and HEAD review verdict.
