# Red-Main Recovery Capability

Pure, zero-I/O culprit attribution, demotion tracking, and signed auto-revert PR planning for recovering red default branches across `melodic-software` repositories without vendor lock-in.

## Guarantees

- `recover-red-main.yml` succeeds without opening or closing an issue or reverting anything when `capabilities.recover-red-main.enabled` is `false` in the default branch's `automation.json`. A missing value counts as enabled. An `automation.json` that fails validation fails the run.
- Files an issue only when the run failed: conclusion `failure`, `timed_out` or `startup_failure`. A cancelled, skipped, neutral or stale run, or one that waits for approval, files nothing. When the conclusion is unknown, because GitHub does not list the run or a re-run of it is not finished, the issue is still filed.
- Reverts only when `options-json` gives both `broker-url` and `broker-audience`, because only the broker's token can push the revert. Without them the decision is `fix-forward`: the issue asks for a fix in a new pull request.
- Confirms persistent check failures across re-runs before attributing culprits.
- Attributes a single unique green-to-red first-parent transition (fails closed on ambiguity).
- Prevents revert-of-revert oscillation, enforces daily revert caps and culprit age limits, and labels culprit PRs `post-merge: reverted` while tagging revert PRs `auto-revert` + `break-glass`.
