# Auto-Merge Slice

Pure fail-closed auto-merge eligibility evaluation and SHA-bound GraphQL mutation builders for `stages.merge` (`factory-pr-pipeline-merge.yml`). Zero Node builtins, zero I/O.

- `auto-merge.ts`: Evaluates pull request merge readiness (`normalizeAutoMergePrNode`, `evaluateAutoMergeEligibility`) while blocking hold labels, forks, drafts, truncated pagination, and non-pass pipeline outcomes.
- `auto-merge-graphql.ts`: GraphQL query (`AUTO_MERGE_QUERY`) and SHA-bound mutation builders (`enablePullRequestAutoMerge`, `enqueuePullRequest`, `mergePullRequest`, `disablePullRequestAutoMerge`, `dequeuePullRequest`).
