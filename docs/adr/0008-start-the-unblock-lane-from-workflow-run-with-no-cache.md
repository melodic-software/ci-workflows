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
- The lane trusts only GitHub-recorded metadata, re-reads the PR, and stops if head moved; merge conflicts need manual dispatch.
- Untrusted text may steer the hold reason or outside-cause claim, but a false reason can only add a hold label. Only while a check is failing, the label is omitted when a clean no-patch run names one of five outside causes or provider limits stop two runs on one commit. Required checks still block; for non-required or merge-queue-only failures, automerge still needs a passing review, though a person can merge. Posted text is sanitized and hidden markers use job values.
