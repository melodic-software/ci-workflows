# Give every agent the open web

The owner decided that cloud agents may reach what local agents reach, whatever their model and harness; more hardening may follow. So every tool profile loads web search and fetch, and a sandboxed shell reaches every public host.

- **Claude Code** runs these agents in auto mode, which checks each web request and shell command. The driver refuses web tools without that check.
- **Codex** searches live, and its network proxy filters shell traffic. A permission profile hides its login file.
- **Gemini CLI** has the web tools but no shell.

Unchanged: hidden logins, write limits, a read-only contents token, no `bypassPermissions`, hosted runners for Codex and Gemini, and no private or cloud metadata addresses. On hosted runners a firewall enforces that for the runner user.

Research differs in two ways: it fails without an opened page, and in a private repository it gets no checkout and only human-written text.

## Considered options

- **Web for research alone.** Previous state; other agents could not read documentation or install packages.
- **Allowlisted hosts.** Nobody can list them ahead, and GitHub itself accepts uploads.
- **Claude Code's documented all-hosts rule, `WebFetch(domain:*)`.** It skips the check of each fetch. `allowedDomains: ["*"]` keeps it, but is measured, not documented.
- **Harness settings alone against private addresses.** Claude Code's sandbox takes no address ranges.

## Consequences

- An agent tricked by a web page, an issue or a package can send out everything it can read, including the code of a private repository. Auto mode lowers this risk but is model judgment; Codex and Gemini have no such check.
- On a self-hosted runner, Claude Code's shell can reach private address ranges, so the operator must filter that network.
- Review evals run without web tools, because their answers are public.
- `research.md` reaches implementation agents as untrusted text.
