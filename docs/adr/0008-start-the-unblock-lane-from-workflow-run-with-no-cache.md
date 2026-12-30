# Start the unblock lane from workflow_run with no cache

Because the unblock lane holds model credentials and can obtain a push token, pull requests must not supply its workflow file. It starts only on `workflow_run` (default branch) or verified manual dispatch, with Actions caching disabled.

## Considered options

- **`pull_request` or review events.** Run from the merge ref, letting a pull request alter the credentialed workflow.
- **`check_run` or `check_suite`.** Neither [triggers workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) for checks created by GitHub Actions.
- **`pull_request_target`.** Fires on pull request activity rather than when CI or review finishes.
- **Scheduled polling.** Delays fixes and wastes runs on passing pull requests.
- **`workflow_dispatch` via `GITHUB_TOKEN`.** Earlier design; dispatches attribute to `github-actions[bot]`, requiring custom dispatcher checks.

## Consequences

- Cold runs with no Actions cache prevent pull request code from poisoning default-branch caches.
- The lane trusts only GitHub-recorded metadata, re-reads the pull request, and stops if head moved; merge conflicts require manual dispatch.
- Untrusted text may steer the agent's hold reason or outside-cause claim, but a false reason can only add a hold label. Hold omission occurs only while a check is failing (five outside causes on a clean no-patch run, or two provider-limit stops) or for non-required/merge-queue-only failures; required checks and review gates still block automerge. Posted text is sanitized and hidden markers use job values.
