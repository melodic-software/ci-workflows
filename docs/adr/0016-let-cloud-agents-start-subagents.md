# Let cloud agents start subagents

The owner decided that cloud agents with Claude Code may start subagents and dynamic workflows. The setting is `execution.harnessSettings["claude-code"]` in `automation.json`. It is on by default; a repository turns it off with an empty `execution.harnessSettings`. Reviews never get it, because the pull request under review supplies `.claude/agents`, and its author could plant a subagent for the reviewer.

- **Claude Code's own settings.** The object holds a small part of [Claude Code's settings format](https://code.claude.com/docs/en/settings-reference), with its key names: `env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, `env.CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` and `workflowSizeGuideline`. The configuration refuses every other key, such as `permissions`, `sandbox`, `hooks` and other variables. Its presence loads the tools `Agent` and `Workflow`.
- **Limits.** Claude Code limits how many agents work at the same time. The pipeline records how many a run started and stops no run for their number; the limits of turns and time still hold. The defaults are in `default-settings.json` next to the driver: 12 agents of a workflow at the same time, because Claude Code would allow only about 2 on four processors, and the guideline `medium`. Claude Code sets the limit of subagents.
- **One file, in a fixed order.** The driver merges the values of the repository over the defaults, puts its own security settings above both, and passes all of it in the file of `--settings`. The file also holds the time Claude Code waits for background work, which is the time limit of the job. In every run, with or without the setting, it turns `ultracode` off, because a checkout could turn it on, and [the limit of subagents then does not hold](https://code.claude.com/docs/en/sub-agents#concurrent-subagent-limit). A checked-out repository cannot replace `workflowSizeGuideline` or `ultracode` of that file (measured by `subagents.check.ts` with Claude Code 2.1.358). The driver withholds `env` of a checkout before Claude Code starts.
- **Harness-neutral orchestration guidance.** A run with the setting gets short guidance in its prompt: single agent by default, subagents for a few independent subtasks, a workflow to fan out over many. It follows the principle of the [lowest level of complexity](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/guide/ai-agent-design-patterns), is in `orchestration-guidance.ts` and names no harness. The driver of each harness adds its tool names and translates the settings. Claude Code starts a workflow only after a direct request, so the text of its driver is one.
- **Same boundaries.** Subagents run inside the same sandbox, with the tools, deny rules and auto mode of the agent that starts them. `subagents.check.ts` tests this with the real Claude Code in CI. A subagent on another machine would leave the sandbox, so a deny rule refuses it, and Claude Code refuses it to a workflow. If work still goes to a cloud session, the run is stopped as a policy violation and hands over nothing, with or without the setting.
- **Same records.** The stream lacks the messages of workflow agents, so the pipeline adds them to the transcript from Claude Code's own files. Usage is the total over all agents.

The setting sits under the harness it belongs to. The configuration refuses it for Codex and Gemini CLI, and so do their drivers.

## Considered options

- **A total of subagents for each run.** Previous state; it stopped runs in which nothing was wrong. Claude Code had such a limit and [removed it in 2.1.224](https://code.claude.com/docs/en/env-vars).
- **An allow rule for `Workflow`.** It is not needed, and auto mode should judge the start of a workflow.

## Consequences

- Nothing limits how many subagents one run starts in total, except its turns and its time. Claude Code stops one workflow at 1,000 agents: https://code.claude.com/docs/en/workflows#behavior-and-limits
- The size guideline is advice to the model, not a limit.
- Subagents share the usage limit of the login. When it is reached, the affected subagents fail, and Claude Code goes on without them: https://code.claude.com/docs/en/workflows
- That auto mode judges each action of a subagent rests on the documentation, because its check runs on a server: https://code.claude.com/docs/en/permission-modes
- Four workflows loaded `Agent` before this decision. Where a repository turns the setting off, they keep it, with the limit of Claude Code.
