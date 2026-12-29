# Give research the open web and nothing worth stealing

One research agent searches and reads the whole web, for public and private repositories. Pages can carry instructions, so the limits are on what the agent holds and can do. Only tool profile `readonly-research` gives an agent web tools.

| Threat | Control |
| --- | --- |
| Hostile page | No shell, edit, write or subagent. Claude Code scans tool results, auto mode checks web requests, and a separate job posts the result. |
| Hostile issue text | Only trusted authors' text. |
| Private content in a query or URL | A private repository gives only what people wrote and edited: no checkout, bot text, labels or `explore.md`. |
| Report that loads a remote image | Published as plain text with visible addresses. |
| The agent's credential | No shell, files only from the workspace, a job token that only reads contents. |
| The runner's network | Deny rules for private addresses. |

A run without auto mode, a web tool or an opened page fails and posts no report.

Remaining risks:

- The text of a private issue can still leave in a query. Auto mode may miss it, and skips the check for documentation sites that Claude Code preapproves.
- Bot text that a person pastes, or that an agent posts under a person's account, counts as that person's.
- A public host name that resolves to a private address passes the deny rules.
- With a metered key, the problem reporter's process can see that key.
- The implementation agent reads `research.md`, so a hostile page can reach it as untrusted text.

## Considered options

- **A list of documentation hosts, public repositories only.** The state before. It can't answer most questions.
- **A private checkout guarded by auto mode.** A model's judgment can't exclude a leak.
- **`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` on.** It turns auto mode off, and protects shell commands and hooks, which this agent lacks.
- **The built-in `web-fetch` subagent.** It needs the Agent tool. A deny rule makes the agent open pages itself.

## Consequences

- In a private repository the agent can't compare its findings with the code.
- `stages.research.enabled: false` turns research off.
