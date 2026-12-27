# Scan public repositories nightly instead of with CodeQL Default Setup

Public repositories need CodeQL coverage without noisy full-language scans on idle code. GitHub's Default Setup scans every language on every push and pull request with no path or changed-language filters, and conflicts with custom SARIF uploads if left enabled. We disable Default Setup and run one reusable Advanced Setup workflow nightly for public repositories only, scanning changed languages with periodic full refreshes and deferring on low API quota.

## Considered options

- **CodeQL Default Setup.** Exhausted shared API quota and scanned idle repositories without path or changed-language filters.
- **Scan pull requests per changed language.** Slated for a follow-up on this reusable workflow for earlier feedback; nightly stays active until that lands.
- **Scan in the merge queue.** Lacks pull request incremental analysis and misses merges outside the queue.
- **No CodeQL.** Leaves public code without semantic security analysis.
- **Scan private repositories too.** Requires paid GitHub Code Security licenses, whereas we spend nothing on GitHub beyond the base plan ([github-iac ADR 0025](https://github.com/melodic-software/github-iac/blob/main/docs/adr/0025-spend-nothing-on-github-beyond-plan-with-bounded-overflow.md)).

## Consequences

- Alerts appear after merge until the planned pull-request scanning change lands.
- Low-quota deferrals exit green and retry on the next nightly run.
