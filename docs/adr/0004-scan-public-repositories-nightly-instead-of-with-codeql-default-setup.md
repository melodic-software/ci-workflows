# Scan public repositories nightly instead of with CodeQL Default Setup

Every public repository should get CodeQL scanning without starving the other workflows that share its GitHub API quota. GitHub's Default Setup scans each push to the default branch or a protected branch, and each pull request into one except those from forks. Those triggers cannot be changed. We run CodeQL from one reusable workflow here instead, called on a nightly schedule. It skips a commit it has already scanned recently and stands aside when quota is low.

## Considered options

- **Default Setup.** Tried twice. On `claude-code-plugins` on 2026-11-12, [the shared quota ran out three times](https://github.com/melodic-software/claude-code-plugins/blob/6503b7a30a148fa47bd6b6c2343cce5e4faba5f8/docs/adr/0099-keep-codeql-code-scanning-off.md) in under two and a half hours, with CodeQL using an estimated 23 to 40 percent of it. It was turned on for every public repository on 2026-12-19 and replaced by this workflow the next day. The reasons given then were noisy alerts and repeat scans of idle repositories, and its settings can fix only the noise.
- **No CodeQL.** The choice between those two trials. It left new code with no CodeQL analysis, and a scheduled scan avoids the load that caused it.
- **Scan private repositories too.** That needs paid GitHub Code Security licenses, and we keep that spending at zero.

## Consequences

- CodeQL reports a problem after it has merged, not on the pull request. Adding a pull request or push trigger to a caller brings back the load that ruled out Default Setup.
- A scan skipped for low quota still shows a green run, and the next automatic attempt is the following night.
