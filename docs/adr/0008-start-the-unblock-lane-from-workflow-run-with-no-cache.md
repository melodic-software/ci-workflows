# Start the unblock lane from workflow_run with no cache

Because the unblock lane holds model credentials and can obtain a push token, PRs must not supply its workflow file. It starts only on `workflow_run` (default branch) or verified manual dispatch, with Actions caching off.

## Considered options

- **`pull_request` or review events.** Run from the merge ref, letting a PR alter the credentialed workflow.
- **`check_run` or `check_suite`.** Neither [triggers workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) for GitHub Actions checks.
- **`pull_request_target`.** Fires on PR activity rather than when CI or review finishes.
- **Scheduled polling.** Delays fixes and wastes runs on passing PRs.
- **`workflow_dispatch` via `GITHUB_TOKEN`.** Earlier design; dispatches attribute to `github-actions[bot]`, requiring custom dispatcher checks.

## Consequences

- Cold runs with no Actions cache stop PR code from poisoning default-branch caches.
- A submitted review reaches the lane through `workflow_run` of a caller on `pull_request_review` that gets no permissions and no secrets. A PR can change that caller, so the lane takes only the review ID and PR number from its run title and reads the review, its author's write access and its commit from GitHub.
- The lane trusts only GitHub-recorded metadata, re-reads the PR, and stops if head moved; merge conflicts need manual dispatch.
- Untrusted text may steer the stop reason or outside-cause claim, but a false one can only add or omit the label `needs-session`, which stops further rounds and the merge; a stop for the owner only comments. Required checks still block; for non-required or merge-queue-only failures, automerge still needs a passing review, though a person can merge. Posted text is sanitized and hidden markers use job values.

## Confirmation

- [`unblock-pull-request.yml`](../../.github/workflows/unblock-pull-request.yml)
- [`check-trusted-trigger-workflow-run.test.cjs`](../../.github/scripts/check-trusted-trigger-workflow-run.test.cjs)
