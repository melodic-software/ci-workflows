# Start the unblock lane from workflow_run with no cache

The unblock lane repairs a pull request after checks fail, automated review ends, or a reviewer requests changes. Because it holds model credentials and can obtain a push token, the pull request must not supply its workflow file. The lane therefore starts only on `workflow_run`, which runs the default branch's copy, or verified manual dispatch, with Actions caching disabled.

## Considered options

- **Start on pull request or review events.** GitHub runs them from the merge ref, letting a pull request alter the credentialed workflow.
- **`check_run` or `check_suite`.** Neither [triggers workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) for checks created by GitHub Actions.
- **`pull_request_target`.** Fires on pull request activity rather than when CI or review finishes.
- **Poll on a schedule.** Delays fixes and spends runs on passing pull requests.
- **Dispatch from `main` via `workflow_dispatch`.** Earlier design; `GITHUB_TOKEN` dispatches name only `github-actions[bot]`, requiring custom dispatcher checks in the trigger gate and broker.

## Consequences

- Runs start cold with no Actions cache so pull request code cannot poison default-branch caches.
- The lane trusts only GitHub-recorded run metadata, re-reads the pull request, and stops if head moved.
- Pull requests with merge conflicts trigger no `pull_request` run and require manual dispatch.
