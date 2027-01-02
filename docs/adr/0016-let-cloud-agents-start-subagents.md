# Let cloud agents start subagents

The owner decided that cloud agents with Claude Code may start subagents and dynamic workflows via `execution.harnessSettings["claude-code"]` in `automation.json` (on by default; opt out with an empty `execution.harnessSettings`). Reviews never get it, because the pull request under review supplies `.claude/agents` and could plant a subagent for the reviewer. Codex and Gemini CLI refuse the setting.

- **Bounded harness settings and precedence.** Only concurrency and size-guideline keys from [Claude Code's settings format](https://code.claude.com/docs/en/settings-reference) are allowed; the driver overlays its own security settings above repository and default values (defaulting to 12 concurrent workflow agents because Claude Code allows only about 2 on four processors). It forces `ultracode` off in every run because a checkout could turn it on and [lift the subagent limit](https://code.claude.com/docs/en/sub-agents#concurrent-subagent-limit); checkouts cannot override `workflowSizeGuideline` or `ultracode` (measured with Claude Code 2.1.358).
- **Harness-neutral orchestration guidance.** Enabled runs receive short guidance following the [lowest level of complexity](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/guide/ai-agent-design-patterns), while each driver supplies tool names (phrased as a direct request for Claude Code because it starts a workflow only after one).
- **Same boundaries and records.** Subagents share the parent sandbox, deny rules, and auto mode; remote cloud-session subagents are refused and fail the run as a policy violation, and workflow-agent transcripts and usage are merged into the run record.

## Considered options

- **A total of subagents for each run.** Previous state; it stopped runs in which nothing was wrong. Claude Code had such a limit and [removed it in 2.1.224](https://code.claude.com/docs/en/env-vars).
- **An allow rule for `Workflow`.** It is not needed, and auto mode should judge the start of a workflow.

## Consequences

- Nothing limits how many subagents one run starts in total, except its turns and its time. Claude Code stops one workflow at 1,000 agents: https://code.claude.com/docs/en/workflows#behavior-and-limits
- The size guideline is advice to the model, not a limit.
- Subagents share the usage limit of the login. When it is reached, the affected subagents fail, and Claude Code goes on without them: https://code.claude.com/docs/en/workflows
- That auto mode judges each action of a subagent rests on the documentation, because its check runs on a server: https://code.claude.com/docs/en/permission-modes
- Four workflows loaded `Agent` before this decision. Where a repository turns the setting off, they keep it, with the limit of Claude Code.

## Confirmation

- [`subagents.check.ts`](../../packages/automation-core/test/subagents.check.ts)
- [`subagents.test.ts`](../../packages/automation-core/src/shared/agent-execution/subagents.test.ts)
- [`harness-settings.test.ts`](../../packages/automation-core/src/shared/configuration/harness-settings.test.ts)
