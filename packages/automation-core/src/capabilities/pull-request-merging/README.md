# `pull-request-merging`

Zero-I/O Dependabot tiering, bot-thread triage, auto-merge eligibility checks, and GraphQL mutation builders.

## Exports

- `classifyDependabotPr`: separates auto-mergeable patch/dev-minor bumps from `reviewOnlyDependencies`, major bumps, and protected paths.
- `triageBotThreads`: distinguishes outdated auto-resolvable bot threads from active bot and human review threads.
- `evaluateAutoMergeEligibility`: validates mergeability, review decisions, checks, unresolved threads, hold labels, and HEAD review verdict.
- `buildEnableAutoMergeMutationSpec` & `buildResolveThreadMutationSpec`: produces typed GraphQL mutation specs.
