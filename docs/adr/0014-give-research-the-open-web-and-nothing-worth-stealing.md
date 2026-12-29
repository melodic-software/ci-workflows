# Give research the open web and nothing worth stealing

One research agent searches and reads the whole web, for public and private repositories. Pages can carry instructions, so the limits are on what the agent holds and can do, not on where it reads. Only tool profile `readonly-research` gives an agent web tools.

| Threat | Control |
| --- | --- |
| Hostile page | No shell, edit or write tool. Claude Code scans tool results, auto mode checks each web request, and a separate job posts the result. |
| Hostile issue text | Research runs only when trusted people or bots wrote the issue and the comments it reads. |
| Private content in a query or URL | A private repository gives no checkout, `explore.md` or bot comments, only what trusted authors wrote in the issue. |
| The agent's own credential | No shell, file tools stay in the workspace, and the job token only reads contents. |
| The runner's network | Deny rules for private addresses. |

**Remaining risk:** the text of a private issue can still leave in a query. The prompt forbids it and auto mode may block it, but neither is certain. A public host name that resolves to a private address passes the deny rules.

## Considered options

- **A list of documentation hosts, public repositories only.** The state before. It can't answer most questions.
- **A private checkout guarded by auto mode.** Auto mode is a model's judgment, so it can't exclude a leak.
- **Web tools as allowed tools.** An allowed tool skips the auto mode check.
- **`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` on.** It turns auto mode off, and it protects shell commands and hooks, which this agent lacks.
- **Codex or Gemini.** Their drivers can't enforce these limits, so they refuse the profile.

## Consequences

- In a private repository the agent can't compare its findings with the code.
- An issue by an untrusted author gets a comment that says why no research ran.
- `discovery.strictCleanRoom` is gone. `stages.research.enabled: false` turns research off.
- Without auto mode, web requests are denied.
