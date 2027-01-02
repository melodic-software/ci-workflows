# merge-risk-policy

## Release a held review

This applies when a review asks for a person, and when only the merge-risk check holds the pull request.

First read the whole review in the `automation-review-nonpass-state-*` artifact of the run that the
hold comment links; the comment can shorten or leave out findings. To accept all of them, approve the request in
the environment `merge-approval` that the comment links. In a repository without it, remove `needs-human`.

- **It answers** the stored review of that commit and diff, if repository, pull request, merge-base
  tree, trusted run and attempt, review and comment are the same. A new base tip or policy digest does
  not matter. If the proof is missing or differs, the workflow reviews again.
- **It never answers** `fail`, `changes-requested`, a Dependabot review, incomplete coverage or an
  unfinished security review.
- **To get a review that can be released** after one that a person started, or after the proof changed,
  push a new commit. In a repository without `merge-approval`, remove `needs-human`.
- **Review by hand**, or open a pull request from a new branch, when the file or commit list is
  incomplete, the head criteria are unreadable, the base branch changed or the review workflow is edited.

A security escalation with only warnings is an advisory pass.
