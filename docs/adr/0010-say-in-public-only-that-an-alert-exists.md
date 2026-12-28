# Say in public only that an alert exists

Security triage runs in this public repository and reads the alerts of every repository, also private ones. Its logs and summaries therefore give totals and fixed warnings only, never a repository name, a position in the inventory or an action of one source. What an issue may say depends on the repository that holds it.

- **Public repository:** a neutral tracker with a hidden marker and one link to the Security tab, without counts, numbers, severities or links to single alerts.
- **Secret scanning:** private repositories only. Every public repository reports the same `skip`, whether or not it has alerts, and an existing public tracker for secrets stays untouched.
- **Private repository:** counts, alert numbers, links, severities and allowed secret metadata, never a raw secret or code. The visibility is read again before each write, and a repository that is no longer private is skipped.

## Consequences

- A dedicated private GitHub App reads and writes, because the workflow's own token can't reach the other repositories. Its two secrets live only in the `security-triage` environment, which accepts the default branch alone.
- Someone who needs the details opens the Security tab or the private scan's summary.
- An incomplete scan never closes a tracker, because it can't show that all findings are gone.
