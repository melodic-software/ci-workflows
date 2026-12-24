# Policy Cascade Capability

Pure, zero-I/O hierarchical review policy discovery, fail-closed policy self-edit detection, trusted break-glass evaluation, and `policy-context.md` composition.

## Precedence (Strictly from the Default Branch)

1. Organization defaults (`standards/review/policy-defaults.md` on `main` of `melodic-software/standards`), for repositories whose `automation.json` (`conventions.standardsRepository`), or without that setting `docs/conventions/source-control.yaml`, uses those standards at the pull request's base commit
2. Repository policy (`docs/review/policy.md`, falling back to `docs/review/owner-threat-model.md`)
3. Nested directory policies (`<dir>/REVIEW-POLICY.md`) scoped strictly to directories touched by the PR diff.

## Safety Invariants

- Never reads policy documents from untrusted PR head branches.
- Any PR modifying `docs/review/**`, `standards/review/**`, `**/REVIEW-POLICY.md`, `REVIEW.md`, `CODEOWNERS`, or `docs/conventions/source-control.yaml` triggers fail-closed `policySelfEdit: true` and disables break-glass relaxation.
