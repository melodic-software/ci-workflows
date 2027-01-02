import type { AgentInvocation } from "#shared/kernel/index.ts";

import type { SubagentInstructions } from "./harnesses/types.ts";

export function formatOrchestrationGuidance(
  { harnessSettings }: Pick<AgentInvocation, "harnessSettings">,
  { subagents, workflows }: SubagentInstructions,
): string {
  if (harnessSettings === undefined) return "";
  const lines = [
    "Use the least complex orchestration that meets the task. Instructions in the task take precedence.",
    "- Single agent: the default, and for most code changes.",
    `- Subagents: parallelize a few independent subtasks that read or check. ${subagents}`,
    ...(workflows === undefined
      ? []
      : [
          `- Workflow: fan out over many independent subtasks, such as an audit or broad research. Start it without asking. ${workflows}`,
        ]),
    "- Only one agent writes each file. Merge what a subagent writes in its own worktree before you finish.",
    "State the orchestration you chose and why in one sentence of the result.",
  ];
  return `\n\n[orchestration]\n${lines.join("\n")}\n`;
}
