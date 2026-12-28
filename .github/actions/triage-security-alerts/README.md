# Security alert triage

[Run the central workflow](../../workflows/on-security-triage.yml) on the default branch.
Start with a single repository and the default dry run.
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

## Disclosure boundary

The central workflow's logs and step summaries are public. Each phase reports
only `planned` or `applied` action totals, `degraded_sources`, `budget_stopped`
and `failed_writes`. Reports omit repository names, inventory positions and
per-source actions. Fixed warnings cover degraded sources, budget stops,
marker conflicts and failed writes.

- **Public repositories** get a neutral CodeQL, Dependabot or Opengrep tracker
  with a hidden marker and one link to the repository's Security tab. It omits
  alert counts, numbers, severities and individual links. Triage closes the
  tracker when it confirms that no alerts remain.
- **Secret scanning** is private only. Each public repository contributes the
  same generic `skip` whether or not it has alerts. Triage leaves existing public
  secret trackers untouched. Review secret alerts in the Security tab.
- **Private repositories** retain counts, alert numbers, canonical alert links,
  available severities and allowlisted secret metadata. No tracker includes
  raw secrets or code snippets. The writer rechecks visibility before each
  private write and skips it if the repository is no longer private.

## Operations

The reader collects open alerts and verifies the App author, label and exact
[rolling issue marker](https://github.com/melodic-software/standards/blob/main/standards/process/issue-tracker.md#recurring-and-rolling-items).
Resolve a conflict by restoring the label or consolidating duplicate marked issues.
Only changed repositories enter the writer token scope.

The [private scanner](../../workflows/maintenance-scan-secrets-and-code.yml)
exports one placeholder per finding, a completeness flag and a digest of the
sorted finding identities. Open the scan summary for rules and locations.
Until the first successful scan with this export, triage reports Opengrep as degraded.
The [triage SARIF](../scan-code/triage.jq) stays complete with only non-fatal
per-file Opengrep `PartialParsing` warnings; any other error marks it
incomplete.
An incomplete scan cannot establish that all findings have cleared.

The [CLI defaults](cli.ts) bound REST requests across both phases.
`SECURITY_TRIAGE_MIN_REMAINING`, `SECURITY_TRIAGE_MAX_REQUESTS` and
`SECURITY_TRIAGE_MAX_PAGES` accept positive integers. Inspect degraded sources
and quota stops in the summary. A stopped run, no usable sources or any failed
change fails the job. Other changes continue after a write failure. If the
resolution comment fails, the issue stays closed. Run again after quota
recovery or narrow the scope.
