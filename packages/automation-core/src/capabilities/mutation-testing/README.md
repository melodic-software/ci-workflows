# `mutation-testing`

Zero-I/O diff-scoped mutant planning, SHA-256 chain integrity verification, `classify-survivors` triage, and advisory reporting (zero numeric `%` threshold gate).

## Exports

- `resolveEffectiveMutationSettings` / `validateMutantCandidate` / `applyValidatedMutantEdit` / `partitionMutantCandidates`: resolves consumer `setupCommand`, `coveringTestCommand`, and partition rules from `automation.json` and validates line-anchored tracked edits safely.
- `buildGenerationChainLink` / `buildPartitionExecutionReceipt` / `buildMergedExecutionReceipt` / `buildClassificationChainLink` / `verifyMutationChain`: tamper-evident SHA-256 execution chain enforcing clean per-partition `git diff --quiet HEAD` restores.
- `classifySurvivingMutants` / `renderMutationSummaryReport`: classifies surviving diff mutants into `actionable-gap`, `equivalent-or-benign`, or `no-coverage` (`hasGateThreshold: false`) and renders `<!-- automation-run-mutation-tests -->` reports.
- `buildDiffMutationSummaryReport` / `formatDiffMutationMarkdown`: legacy compatible diff-scoped summary report.
