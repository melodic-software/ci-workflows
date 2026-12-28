# merge-risk-policy

Pure TypeScript threat-model-aware merge-risk policy engine separating three orthogonal dimensions (**Actor Trust** × **Change Direction** × **Blast Radius / Reversibility**) into a 3-tier configurable decision (`allow`, `allow-with-digest`, `hold-critical`) with a SHA-bound auditable **Owner-Release Contract** and structured async risk digest renderer.

## Modules

- `types.ts`: Orthogonal dimension IR, policy configuration, owner-release contract, and digest payload types.
- `actor-trust.ts`: Evaluates `untrusted-external`, `verified-dependabot`, `org-automation-bot`, and `trusted-owner`.
- `change-direction.ts`: Classifies diff hunks as `permission-widening`, `control-weakening`, `cost-increasing`, `control-hardening`, or `neutral-or-docs`.
- `cron-frequency.ts`: Compares the schedule of a workflow before and after a change by its number of runs.
- `workflow-structure.ts`: Lists the lines of a parsed workflow by job and step, whatever their position or indentation.
- `workflow-hunk-checks.ts`: Finds unpinned actions, removed gate actions, and removed or changed `permissions` and `if` lines in a diff.
- `blast-radius.ts`: Classifies touched and renamed paths as `reversible-local`, `reversible-ci`, `trust-root-control-plane`, or `irreversible-live-prod`.
- `owner-release.ts`: Verifies SHA-bound owner release receipts (approved owner review, `/release-hold <sha>` on the first line without indentation, or `<!-- owner-risk-release sha=<40-hex> -->`).
- `policy-matrix.ts`: Combines dimensions into `allow`, `allow-with-digest`, or `hold-critical`.
- `digest-renderer.ts`: Builds structured JSON/Markdown async awareness digests.

## When an owner can answer `escalate`

A verified receipt such as `/release-hold <sha>` answers only the findings in the trusted
held comment for that exact head. Removing `needs-human` reuses the completed code and
security reviews without calling the models again. The stored run, attempt, base, head,
policy digest and findings must match the comment and current review context. The
publisher verifies the receipt again and writes the release into the new pass file.
If proof is unavailable or different, push a new commit for a full review.
A release never clears `fail`, `changes-requested` or an unfinished security review.

## What a workflow change releases

The review stages the parsed workflow of the merge base and of the head. With both, the rule releases:

- an action of `actions`, `github`, or the repository owner whose `actions.lock` entry has the same commit in the base and the head. The lock covers steps only, so a call of a reusable workflow by branch or tag does not count as pinned;
- a write permission, `secrets: inherit`, or `continue-on-error: true` that stays in its place but has another position or indentation;
- a schedule that runs no more often than before.

A place is the job and the keys that lead to the line. For a step it is also the `id`, the `name`, the action without its version, and the `run` text. The rule tells otherwise identical steps apart by their whole text. For a setting on a `parallel` group, it compares all group settings and the full definitions of its members. Only `jobs.<job_id>.steps` and `runs.steps` are step lists. For other lists, including a matrix axis named `steps`, the rule compares whole entries. A line whose place changed in any of these stays held.

A changed schedule stays held when the runs cannot be counted, when one of its cron lines never runs, or when the workflow names `event.schedule`. Without the parsed workflows, only line comparison remains and every added cron line stays held.

## What the rule cannot see

- Whether a changed gate is as strict as before. It compares `if` and `permissions` lines as text, so a harmless rewrite stays held, and a gate that moves to another job in the same diff counts as kept.
- A schedule that is read outside the workflow file or without `event.schedule`: in a called workflow, an action, a script, or `toJSON(github.event)`. A job that depends on the old cron line can then stop without a hold.
- Whether a rarer schedule still runs often enough, or whether a removed schedule was needed.
- A change to unchanged lines: a job that already had write permission or `continue-on-error: true` can get new steps, and a step that keeps its name and command can get other inputs, without a signal from these rules.
