# ci-workflows

Reusable composite actions and workflows for `melodic-software`.

## Contract

Inputs, defaults, and contracts are defined inline in `.github/actions/*/action.yml`, `.github/workflows/*.yml`, and `.github/scripts/*.test.cjs`.

## Actions

See `.github/actions/*/action.yml`.

## Reusable workflows

See `.github/workflows/*.yml`.

## Claude lanes — shared consumption contract

See [`schemas/lane-outcome.v1.schema.json`](schemas/lane-outcome.v1.schema.json) and [ADR 0011](docs/adr/0011-record-lane-outcomes-on-check-runs-with-public-safe-fields.md).

## Policy ownership and action inputs

Reusable policy lives in [`melodic-software/standards`](https://github.com/melodic-software/standards).

## Glossary

Repository-local terms live in [GLOSSARY.md](GLOSSARY.md).

## When nothing runs

- Lanes run only while `AUTOMATION_LANES_ENABLED` (organization) and `AUTOMATION_LANES_REPO_ENABLED` (repository) are both `true`; unset counts as off. [`switches.json`](https://github.com/melodic-software/standards/blob/main/components/configuration-switches/switches.json) lists every switch.
- `merge-pull-request.yml` and `review-pull-request.yml` test them after a runner has started. A caller that wants no runner while a switch is off keeps its own condition in front.
- `recover-red-main.yml` also skips cleanly when default-branch `automation.json` sets `capabilities.recover-red-main.enabled: false`.
- To stop `pr-automerge-dependabot-fleet.yml` across all repositories at once, [disable its caller workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows) in `melodic-software/standards`. Repository `automation.json` merge switches apply to agent lanes and do not stop the fleet job.
- Adding `needs-human` when it is already present leaves no GitHub event. To take over a review hold, remove `needs-human` and add it again.

## When a check is broken

1. Fix the check where it lives (`ci-workflows` for an action, `melodic-software/standards` for its rules). Callers on `@main` get the fix on their next run.
2. If the fix must wait, merge an `automation.json` edit turning the check off alone, while the check still passes on that edit.
3. If the check fails on every change, that edit included, ask an organization owner to merge the fix or the edit past `ci-status`. Only an owner may do this, and each use needs a break-glass issue within 24 hours ([github-iac break-glass policy](https://github.com/melodic-software/github-iac/blob/main/README.md#release-tag-authority-and-break-glass)).

Turn the check back on once fixed. Loosening the caller workflow, raising a limit, or adding an exclusion does not repair a check.

## Set up security triage

[`on-security-triage.yml`](.github/workflows/on-security-triage.yml) reports a skip until its App exists:

1. Register a private GitHub App for the organization with the permissions that the workflow's two token steps name. Install it on every repository to triage and keep its slug: triage recognizes its issues by it.
2. Record the App under `org_app_installations.apps` in `github-iac/.github/governance-verify/expected-org-security.json`, and check that the `recurring` label exists.
3. Store `SECURITY_TRIAGE_APP_CLIENT_ID` and `SECURITY_TRIAGE_APP_PRIVATE_KEY` only in the `security-triage` environment, limited to the default branch in `github-iac`.
4. Start with one repository and the default dry run.

If a marker conflicts, restore the label or merge the duplicate issues. After a stop for quota, run again later or choose fewer repositories. Public repositories receive neutral trackers linking to the Security tab without alert details; private repositories receive counts and links without raw secrets or code.
