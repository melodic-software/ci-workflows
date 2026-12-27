# Scan public repositories nightly instead of with CodeQL Default Setup

Public repositories need CodeQL coverage without noisy full-language scans on idle code. GitHub's Default Setup scans every language on every push and pull request with no path or changed-language filters, and conflicts with custom SARIF uploads if left enabled. We disable Default Setup and run one reusable Advanced Setup workflow for public repositories only: pull requests scan only CodeQL languages touched by the diff, while a nightly default-branch check (`max-age-days: 6`) refreshes unchanged languages weekly, catches merged fork pull requests and low-quota deferrals within a day, and keeps `CODEQL_OVERLAY_DATABASE_MODE: none` for deterministic full-database scans without cache bleed.

## Considered options

- **CodeQL Default Setup.** Exhausted shared API quota and scanned idle repositories without path or changed-language filters.
- **Nightly-only scanning.** Delayed alerts until after merge, lowering fix rates compared with pull-request feedback.
- **Weekly-only default-branch schedule.** Left merged fork pull requests (skipped at PR time because fork tokens lack `security-events: write`) and low-quota deferrals unscanned on `main` for up to seven days.
- **Scan in the merge queue.** Lacks pull request incremental analysis and misses merges outside the queue.
- **No CodeQL.** Leaves public code without semantic security analysis.
- **Scan private repositories too.** Requires paid GitHub Code Security licenses, whereas we spend nothing on GitHub beyond the base plan ([github-iac ADR 0025](https://github.com/melodic-software/github-iac/blob/main/docs/adr/0025-spend-nothing-on-github-beyond-plan-with-bounded-overflow.md)).

## Consequences

- Same-repository pull requests on public repositories receive changed-language CodeQL alerts before merge while skipping untouched languages cleanly.
- Private and internal repositories skip before launching jobs or API calls (`0` paid minutes) and remain on Opengrep (ADR 0005).
- Fork pull requests and low-quota PR deferrals exit green and are scanned by the next nightly default-branch run; unchanged languages refresh on a 7-day cadence (`max-age-days: 6`).
