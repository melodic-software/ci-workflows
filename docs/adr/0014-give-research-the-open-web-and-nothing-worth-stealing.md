# Give research the open web and nothing worth stealing

One research agent searches and reads the open web for all repos via `readonly-research` (the only profile with web tools). Because pages may carry hostile instructions, it has no shell, edit, write, or subagent tools, reads only workspace files, holds a read-only contents token, denies private IPs, scans tool results under Claude Code auto mode, publishes plain-text links in a separate job (no remote images), and fails closed without auto mode, web tools, or an opened page. Every repo supplies only trusted authors' issue text; private repos limit input to human-written/edited text (no checkout, bot text, labels, or `explore.md`).

## Considered options

- **Allowlisted doc hosts, public repos only.** Previous state; could not answer most questions.
- **Private checkout under auto mode.** Model judgment cannot exclude leaks.
- **`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` on.** Disables auto mode to protect shell/hooks this agent lacks.
- **Built-in `web-fetch` subagent.** Needs the Agent tool; a deny rule forces direct fetches.

## Consequences

- In private repos, the agent cannot compare findings against code; `stages.research.enabled: false` disables research.
- Remaining risks: private issue text can leak in queries (auto mode may miss or skip preapproved doc sites); human-pasted/posted bot text counts as trusted; public hostnames resolving to private IPs bypass deny rules; metered keys are visible to the problem-reporter process; `research.md` reaches implementation agents as untrusted text.
