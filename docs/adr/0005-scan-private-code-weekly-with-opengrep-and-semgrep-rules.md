# Scan private code weekly with Opengrep and Semgrep's community rules

Private repositories have no code scanner, because GitHub charges for one there ([0004](0004-scan-public-repositories-nightly-instead-of-with-codeql-default-setup.md)). `maintenance-scan-secrets-and-code.yml` gives them one: [Opengrep](https://github.com/opengrep/opengrep) with the security rules of [`semgrep/semgrep-rules`](https://github.com/semgrep/semgrep-rules), beside a gitleaks scan of the whole Git history. Both only report. Opengrep is LGPL-2.1 software with [no account, login or telemetry](https://github.com/opengrep/opengrep/blob/v2.1.0/AGENTS.md), and it ships as one signed binary, so one checksum pins it.

## Considered options

- **Semgrep Community Edition.** The engine Opengrep was forked from, under the same license. It can [send usage metrics](https://docs.semgrep.dev/metrics) when it takes rules from Semgrep's registry or somebody is logged in, so a setting would have to keep them off. It installs from PyPI with many dependencies, each of which would need its own pinned hash.
- **`opengrep/opengrep-rules`.** An older copy of the rules under LGPL-2.1 with the Commons Clause. It has not changed since January 2025, and its README says it is meant for research, testing and benchmarking.
- **CodeQL's command-line tool.** Its [license](https://github.com/github/codeql-cli-binaries/blob/main/LICENSE.md) does not cover automated analysis of private code without GitHub Code Security.

## Consequences

- The [Semgrep Rules License](https://semgrep.dev/legal/rules-license/) allows internal business use only. The rules may scan our own code, but nobody may copy them into a repository or offer the scan to others. The workflow downloads them on each run for that reason.
- `semgrep-rules` has no releases, so its pin is a commit and moves by hand.
- A finding does not fail the run, so someone has to read the job summaries.
