# merge-risk-policy

Pure TypeScript threat-model-aware merge-risk policy engine separating three orthogonal dimensions (**Actor Trust** × **Change Direction** × **Blast Radius / Reversibility**) into a 3-tier configurable decision (`allow`, `allow-with-digest`, `hold-critical`) with a SHA-bound auditable **Owner-Release Contract**.

The tier never holds a pull request, although `preview-merge-risk` and the `merge-risk` preflight provider in `standards` still print it as a hold. The review uses only `owner-release.ts` and `blast-radius.ts`.

## Modules

- `types.ts`: Orthogonal dimension IR, policy configuration, and owner-release contract.
- `actor-trust.ts`: Evaluates `untrusted-external`, `verified-dependabot`, `org-automation-bot`, and `trusted-owner`.
- `change-direction.ts`: Classifies diff hunks as `permission-widening`, `control-weakening`, `cost-increasing`, `control-hardening`, or `neutral-or-docs`.
- `cron-frequency.ts`: Compares the schedule of a workflow before and after a change by its number of runs.
- `workflow-structure.ts`: Lists the lines of a parsed workflow by job and step, whatever their position or indentation.
- `workflow-hunk-checks.ts`: Finds unpinned actions, removed gate actions, and removed or changed `permissions` and `if` lines in a diff.
- `blast-radius.ts`: Classifies touched and renamed paths as `reversible-local`, `reversible-ci`, `trust-root-control-plane`, or `irreversible-live-prod`.
- `owner-release.ts`: Verifies SHA-bound owner release receipts (approved owner review, `/release-hold <sha>` on the first line without indentation, or `<!-- owner-risk-release sha=<40-hex> -->`).
- `policy-matrix.ts`: Combines dimensions into `allow`, `allow-with-digest`, or `hold-critical`.

## Release a review escalation

First read the whole review in the `automation-review-nonpass-state-*` artifact of the run that the
hold comment links; the comment can shorten or leave out findings. To accept all of them, comment
`/release-hold <full head SHA>` and remove `needs-human`.

- **It answers** the stored review of that commit and diff, if repository, pull request, merge-base
  tree, trusted run and attempt, review and comment are the same. A new base tip or policy digest does
  not matter. If the proof is missing or differs, the workflow reviews again.
- **It never answers** `fail`, `changes-requested`, a Dependabot review, incomplete coverage or an
  unfinished security review.
- **To get a review that can be released** after one that a person started, or after the proof changed,
  remove `needs-human`.
- **Review by hand**, or open a pull request from a new branch, when the file or commit list is
  incomplete, the head criteria are unreadable, the base branch changed or the review workflow is edited.

A security escalation with only warnings is an advisory pass.

## What a workflow change may do without a critical rating

A caller can pass the parsed workflow of the merge base and of the head (`documents`) and the unchanged pins (`pinnedFirstPartyActions`). No caller does so today. With both, the rule does not rate as critical:

- an action of `actions`, `github`, or the repository owner whose `actions.lock` entry has the same commit in the base and the head. The lock covers steps only, so a call of a reusable workflow by branch or tag does not count as pinned;
- a write permission, `secrets: inherit`, or `continue-on-error: true` that stays in its place but has another position or indentation;
- a schedule that runs no more often than before.

A place is the job and the keys that lead to the line. For a step it is also the `id`, the `name`, the action without its version, and the `run` text. The rule tells otherwise identical steps apart by their whole text. For a setting on a `parallel` group, it compares all group settings and the full definitions of its members. Only `jobs.<job_id>.steps` and `runs.steps` are step lists. For other lists, including a matrix axis named `steps`, the rule compares whole entries. A line whose place changed in any of these is rated critical.

A changed schedule is rated critical when the runs cannot be counted, when one of its cron lines never runs, or when the workflow names `event.schedule`. Without the parsed workflows, only line comparison remains and every added cron line is rated critical.

## What the rule cannot see

- Whether a changed gate is as strict as before. It compares `if` and `permissions` lines as text, so a harmless rewrite is rated critical, and a gate that moves to another job in the same diff counts as kept.
- A schedule that is read outside the workflow file or without `event.schedule`: in a called workflow, an action, a script, or `toJSON(github.event)`. A job that depends on the old cron line can then stop without a critical rating.
- Whether a rarer schedule still runs often enough, or whether a removed schedule was needed.
- A change to unchanged lines: a job that already had write permission or `continue-on-error: true` can get new steps, and a step that keeps its name and command can get other inputs, without a signal from these rules.
