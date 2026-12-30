# Give research the open web and nothing worth stealing

One research agent searches and reads the open web for public and private repositories using tool profile `readonly-research` (the only profile with web tools). Because pages can carry hostile instructions, the agent holds no shell, edit, write, or subagent tools, uses a read-only contents token, denies private network addresses, runs under Claude Code auto mode with a separate publishing job (plain-text links, no remote images), and fails closed if auto mode, web tools, or opened pages are missing. Private repositories supply only trusted human-authored issue text (no checkout, bot text, labels, or `explore.md`).

## Considered options

- **Allowlisted doc hosts, public repos only.** Previous state; could not answer most questions.
- **Private checkout guarded by auto mode.** Model judgment cannot exclude leaks.
- **`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` on.** Disables auto mode to protect shell/hooks this agent lacks.
- **Built-in `web-fetch` subagent.** Needs the Agent tool; a deny rule forces direct page fetches.

## Consequences

- In private repositories, the agent cannot compare findings against code; `stages.research.enabled: false` disables research.
- Remaining risks: private issue text can leak in queries (auto mode may miss or skip preapproved doc sites); human-pasted/posted bot text counts as trusted; public hostnames resolving to private IPs bypass deny rules; metered keys are visible to the problem-reporter process; `research.md` reaches implementation agents as untrusted text.
