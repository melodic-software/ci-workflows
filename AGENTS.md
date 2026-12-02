# ci-workflows

## Code Review Rules

Each line names a rule CI does not enforce; the linked file states it in full.

- Org-wide criteria: [`REVIEW.md`](https://github.com/melodic-software/standards/blob/main/REVIEW.md) in `melodic-software/standards`.
- Claude lane security model (`SECURITY MODEL` headers):
  [`pr-review-cli.yml`](.github/workflows/pr-review-cli.yml) and
  [`intake-triage.yml`](.github/workflows/intake-triage.yml).
- Claude lane checks stay advisory: [rule](README.md#claude-lanes--shared-consumption-contract).
- Configurable, not forkable: [rule](README.md#contract).
- Policy is authored in standards; `fixtures/` configs only exercise contracts:
  [rule](README.md#policy-ownership-and-action-inputs).
- The reference, exec-bit, machine-path and comment-marker actions are the only implementation of
  their guards; pattern bodies change in standards: [rule](README.md#guard-actions-are-the-only-implementation).
- Lanes consolidate as composite actions: [rule](README.md#pr-run-checksyml).
- `CI Status` stays the single required check: [rule](README.md#contract).
