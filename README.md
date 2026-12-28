# ci-workflows

Reusable composite actions and workflows for `melodic-software`.

## Contract

Inputs, defaults, and contracts are defined inline in `.github/actions/*/action.yml`, `.github/workflows/*.yml`, and `.github/scripts/*.test.cjs`.

## Actions

See `.github/actions/*/action.yml`.

## Reusable workflows

See `.github/workflows/*.yml`.

## Claude lanes — shared consumption contract

See [docs/lane-outcome.md](docs/lane-outcome.md).

## Policy ownership and action inputs

Reusable policy lives in [`melodic-software/standards`](https://github.com/melodic-software/standards).

## Set up security triage

[`on-security-triage.yml`](.github/workflows/on-security-triage.yml) reports a skip until its App exists:

1. Register a private GitHub App for the organization with the permissions that the workflow's two token steps name. Install it on every repository to triage and keep its slug: triage recognizes its issues by it.
2. Record the App under `org_app_installations.apps` in `github-iac/.github/governance-verify/expected-org-security.json`, and check that the `recurring` label exists.
3. Store `SECURITY_TRIAGE_APP_CLIENT_ID` and `SECURITY_TRIAGE_APP_PRIVATE_KEY` only in the `security-triage` environment, limited to the default branch in `github-iac`.
4. Start with one repository and the default dry run.

If a marker conflicts, restore the label or merge the duplicate issues. After a stop for quota, run again later or choose fewer repositories. What it may publish: [ADR 0010](docs/adr/0010-say-in-public-only-that-an-alert-exists.md).
