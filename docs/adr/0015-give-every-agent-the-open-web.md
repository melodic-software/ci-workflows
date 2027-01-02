# Give every agent the open web

The owner decided that cloud agents may reach what local agents reach, whatever their model and harness; more hardening may follow. Every tool profile loads web search and fetch, and sandboxed shells reach every public host when allowed below.

- **Claude Code** runs in auto mode so each web request and shell command is checked; passing shell allow rules such as `Bash(curl *)` would skip that check, whereas a skill's `allowed-tools` does not (measured with 2.1.358), and [a subagent's `permissionMode` is ignored](https://code.claude.com/docs/en/sub-agents#permission-modes). Outside auto mode, the driver refuses web tools and limits the shell to GitHub; a run that starts in another mode fails and hands over neither a report nor a patch.
- **Codex** filters shell traffic through its network proxy with a hidden login; **Gemini CLI** approves web tools ahead without a shell because its plan mode refuses `web_fetch` without a person.
- **Unchanged boundaries:** hidden logins, write limits, a read-only contents token, no `bypassPermissions`, hosted runners for Codex and Gemini, and a fail-closed Linux firewall blocking private and cloud metadata addresses (leaving DNS and the machine's own addresses open because Ubicloud serves DNS and the Actions cache from private addresses).
- **Research** gets the same checkout and trusted text in private and public repositories, and fails without an opened page.

## Considered options

- **Web for research alone.** Previous state; other agents could not read documentation or install packages.
- **Research in private repositories without a checkout and with human-written text only.** Previous state; research answered without knowing the code and refused issues that a bot wrote or edited, while the other agents already read private code with web access.
- **Allowlisted hosts.** Nobody can list them ahead, and GitHub itself accepts uploads.
- **Claude Code's documented all-hosts rule, `WebFetch(domain:*)`.** It skips the check of each fetch. `allowedDomains: ["*"]` keeps it, but is measured with Claude Code 2.1.358, not documented: https://code.claude.com/docs/en/permissions#allow-or-deny-every-fetch
- **Harness settings alone against private addresses.** Claude Code's sandbox takes no address ranges.
- **Read rules for `/proc`, where other processes show their logins.** Claude Code 2.1.358 already refuses its file tools there, the sandbox hides those processes from the shell, and a rule for all of `/proc` refused ordinary shell commands.

## Consequences

- An agent tricked by a web page, an issue or a package can send out everything it can read, including the code of a private repository. That now includes research runs in private repositories, which had no checkout before. Auto mode lowers this risk but is model judgment; Codex and Gemini have no such check.
- Auto mode judges a command, not the connections of the program it starts. The specification check runs the code and packages of the pull request in its shell, so they can send out the checkout unchecked. The same holds for tests and installs of every agent with a shell.
- A Linux runner that cannot set firewall rules, such as a container without that right, runs no agents.
- An agent with a shell can read files outside the repository, except logins and settings that the driver names.
- Claude Code's shell reaches services on its own machine by address. The agent job starts none, but Ubicloud runs the Actions cache there, behind a random path that the driver hides. The sandbox itself connects over loopback, so a firewall cannot refuse it, and deny rules for single addresses miss 127.0.0.2 and the decimal form.
- Review evals run without web tools, because their answers are public.
- `research.md` reaches implementation agents as untrusted text.

## Confirmation

- [`login-reads.check.ts`](../../packages/automation-core/test/login-reads.check.ts)
- [`web-tools.test.ts`](../../packages/automation-core/src/shared/agent-execution/web-tools.test.ts)
- [`agent-web-access.test.cjs`](../../.github/scripts/agent-web-access.test.cjs)
