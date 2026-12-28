# Security alert triage

[Run the central workflow](../../workflows/on-security-triage.yml) on the default branch.
Start with a single repository and the default dry run. The summary uses one-based
positions in the reader token’s installation inventory before filtering. A token
scoped to one repository may have only that repository in its inventory.
Filter by source to investigate a degraded feed. An empty selection covers every source.

## Provisioning

Register a dedicated private GitHub App for the organization. Install it on all
target repositories. Record its identity, selection and grants under
`org_app_installations.apps` in `github-iac/.github/governance-verify/expected-org-security.json`
and verify the existing `recurring` label is available. Keep the App slug stable.

Grant the repository permissions in the workflow's two token steps, with implicit
metadata read. GitHub calls the Dependabot alerts grant `vulnerability_alerts`.
In `github-iac`, restrict the `security-triage` environment of `ci-workflows` to
the default branch. Store `SECURITY_TRIAGE_APP_CLIENT_ID` and
`SECURITY_TRIAGE_APP_PRIVATE_KEY` only there. The job uses no custom deployment rules.
It reports a skip until both secrets exist.

## Operations

The reader collects open alerts and verifies the App author, label and exact
[rolling issue marker](https://github.com/melodic-software/standards/blob/main/standards/process/issue-tracker.md#recurring-and-rolling-items).
Resolve a conflict by restoring the label or consolidating duplicate marked issues.
Only changed repositories enter the writer token scope. Secret scanning trackers
are private only. Check the Security tab privately when the summary reports
`public-secret-suppressed`. The count covers repositories, and triage leaves any
existing public secret trackers untouched.

The [private scanner](../../workflows/maintenance-scan-secrets-and-code.yml)
exports one placeholder per finding, a completeness flag and a digest of the
sorted finding identities. Open the scan summary for rules and locations.
Until the first successful scan with this export, triage reports missing evidence.
An incomplete scan cannot establish that all findings have cleared.

The [CLI defaults](cli.ts) bound REST requests across both phases.
`SECURITY_TRIAGE_MIN_REMAINING`, `SECURITY_TRIAGE_MAX_REQUESTS` and
`SECURITY_TRIAGE_MAX_PAGES` accept positive integers. Inspect degraded sources
and quota stops in the summary. A stopped run, no usable sources or any failed
change fails the job. Other changes continue after a write failure. If the
resolution comment fails, the issue stays closed. Run again after quota
recovery or narrow the scope.
