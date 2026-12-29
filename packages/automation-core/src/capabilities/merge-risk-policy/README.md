# merge-risk-policy

What is left of the merge-risk policy. No rating holds a pull request.

- `blast-radius.ts`: `touchesProtectedPath` tells whether a change touches a protected path, such as a workflow, `CODEOWNERS`, infrastructure or automation settings. The review uses it to decide which changes are sensitive and which files must not go unseen.
- `owner-release.ts`: verifies that the owner released one commit: an approving review, `/release-hold <sha>` on the first line without indentation, or `<!-- owner-risk-release sha=<40-hex> -->`.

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
