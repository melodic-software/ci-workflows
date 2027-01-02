# Give every agent the open web

The owner decided that cloud agents may reach what local agents reach, whatever their model and harness; more hardening may follow. So every tool profile loads web search and fetch, and a sandboxed shell reaches every public host.

- **Claude Code** runs these agents in auto mode, which checks each web request and shell command. The driver refuses web tools without that check, and passes no allow rule for the shell, because a rule such as `Bash(curl *)` skips it. The same rule in a skill's `allowed-tools` does not skip it (measured with 2.1.358), and [a subagent's `permissionMode` is ignored](https://code.claude.com/docs/en/sub-agents#permission-modes). A run that started in another mode fails and hands over neither a report nor a patch. Outside auto mode, a shell reaches only GitHub.
- **Codex** searches live, and its network proxy filters shell traffic. A permission profile hides its login file.
- **Gemini CLI** has the web tools but no shell. The driver approves them ahead, because its plan mode refuses `web_fetch` without a person.

Unchanged: hidden logins, write limits, a read-only contents token, no `bypassPermissions`, hosted runners for Codex and Gemini, and no private or cloud metadata addresses. On Linux a firewall enforces that for the runner user, and a job that cannot set it fails. DNS and the machine's own addresses stay open, because Ubicloud serves DNS and the Actions cache from private addresses.

Research differs in one way: it fails without an opened page. It gets the same checkout and the same text by trusted authors in every repository, private or public.

## Considered options

- **Web for research alone.** Previous state; other agents could not read documentation or install packages.
- **Research in private repositories without a checkout and with human-written text only.** Previous state; research answered without knowing the code and refused issues that a bot wrote or edited, while the other agents already read private code with web access.
- **Allowlisted hosts.** Nobody can list them ahead, and GitHub itself accepts uploads.
- **Claude Code's documented all-hosts rule, `WebFetch(domain:*)`.** It skips the check of each fetch. `allowedDomains: ["*"]` keeps it, but is measured with Claude Code 2.1.358, not documented: https://code.claude.com/docs/en/permissions#allow-or-deny-every-fetch
- **Harness settings alone against private addresses.** Claude Code's sandbox takes no address ranges.
- **Read rules for `/proc`, where other processes show their logins.** Claude Code 2.1.358 already refuses its file tools there, and the sandbox hides those processes from the shell. A rule for all of `/proc` also refused ordinary shell commands. `login-reads.check.ts` tests the reads in CI instead.

## Consequences

- An agent tricked by a web page, an issue or a package can send out everything it can read, including the code of a private repository. That now includes research runs in private repositories, which had no checkout before. Auto mode lowers this risk but is model judgment; Codex and Gemini have no such check.
- Auto mode judges a command, not the connections of the program it starts. The specification check runs the code and packages of the pull request in its shell, so they can send out the checkout unchecked. The same holds for tests and installs of every agent with a shell.
- A Linux runner that cannot set firewall rules, such as a container without that right, runs no agents.
- An agent with a shell can read files outside the repository, except logins and settings that the driver names.
- Claude Code's shell reaches services on its own machine by address. The agent job starts none, but Ubicloud runs the Actions cache there, behind a random path that the driver hides. The sandbox itself connects over loopback, so a firewall cannot refuse it, and deny rules for single addresses miss 127.0.0.2 and the decimal form.
- Review evals run without web tools, because their answers are public.
- `research.md` reaches implementation agents as untrusted text.
