# Let cloud agents start subagents

The owner decided that cloud agents with Claude Code may start subagents and dynamic workflows, where a repository allows it. The setting is `execution.harnessSettings["claude-code"].maxSubagents` in `automation.json`: the most subagents that one run may start. It is off by default.

- **One setting.** It loads the tools `Agent` and `Workflow`. The driver derives the number that may work at the same time from it, and the time Claude Code waits for background work from the time limit of the job.
- **Limit.** Claude Code limits only how many work at the same time. So the pipeline counts them in the output stream, nested ones and those of workflows too, and stops a run that asks for more. A subagent that is resumed counts once. The run fails and names the setting, and no second attempt starts, because it would get the whole limit again.
- **Same boundaries.** Subagents run inside the same sandbox, with the tools, deny rules and auto mode of the agent that starts them. `subagents.check.ts` tests this with the real Claude Code in CI. A subagent on another machine would leave the sandbox, so a deny rule refuses it, and Claude Code refuses it to a workflow. If work still goes to a cloud session, the run is stopped as a policy violation and hands over nothing, with or without the setting.
- **Same records.** The stream lacks the messages of workflow agents, so the pipeline adds them to the transcript from Claude Code's own files. Usage is the total over all agents.

The setting sits under the harness it belongs to. The configuration refuses it for Codex and Gemini CLI, and so do their drivers.

## Considered options

- **A hook that counts.** The driver turns hooks off, because a checkout could bring its own.
- **An allow rule for `Workflow`.** It is not needed, and auto mode should judge the start of a workflow.

## Consequences

- The run stops after the start of the first subagent above the limit, not before it. A workflow announces its agents together, so most of them are still waiting then.
- The number of agents in a workflow comes from a field of the output stream that the documentation does not name. `subagents.check.ts` fails when a new version of Claude Code drops it.
- Subagents share the usage limit of the login. When it is reached, the affected subagents fail, and Claude Code goes on without them: https://code.claude.com/docs/en/workflows
- That auto mode judges each action of a subagent rests on the documentation, because its check runs on a server: https://code.claude.com/docs/en/permission-modes
- Four workflows loaded `Agent` before this decision. Without the setting they keep it, without a limit.
