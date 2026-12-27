# Scan private code with Opengrep and Semgrep's community rules

Private repositories lack CodeQL because GitHub charges for code security there ([0004](0004-scan-public-repositories-nightly-instead-of-with-codeql-default-setup.md)). A reusable workflow therefore scans private repositories with [Opengrep](https://github.com/opengrep/opengrep) and the security rules of [`semgrep/semgrep-rules`](https://github.com/semgrep/semgrep-rules) beside a full-history gitleaks scan, reporting findings without failing runs. Opengrep is LGPL-2.1 software with no account, login, or telemetry, shipped as standalone architecture binaries pinned by SHA-256 checksums. Callers own the schedule.

## Considered options

- **Semgrep Community Edition.** Can send telemetry unless disabled and installs from PyPI with many dependencies to hash-pin.
- **`opengrep/opengrep-rules`.** Archived read-only and intended for research, testing, and benchmarking rather than ongoing defense.
- **CodeQL CLI.** Its [license](https://github.com/github/codeql-cli-binaries/blob/main/LICENSE.md) excludes automated scanning of private code without GitHub Code Security.

## Consequences

- The [Semgrep Rules License](https://semgrep.dev/legal/rules-license/) allows internal business use only and forbids vendoring rules or offering external scans, so runs download rules dynamically.
- `semgrep-rules` publishes no releases, so its pinned commit and archive checksum update manually.
- Findings are report-only and appear in job summaries rather than failing checks.
- [Post-merge triage](../../.github/actions/triage-security-alerts/README.md) also consumes a code-free SARIF report from private default-branch runs.
