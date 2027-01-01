import type { AgentInvocation } from "#shared/kernel/index.ts";

import type { SubagentInstructions } from "./harnesses/types.ts";

export function formatWorkingRule(
  { harnessSettings }: Pick<AgentInvocation, "harnessSettings">,
  { subagents, workflows }: SubagentInstructions,
): string {
  if (harnessSettings === undefined) return "";
  const lines = [
    "Unless the task says otherwise, choose your way of working by this rule:",
    "- Small or connected work, and most code changes: work alone.",
    `- A few independent things to read or check: use subagents. ${subagents}`,
    ...(workflows === undefined
      ? []
      : [
          `- Many independent parts, such as an audit or broad research: use a workflow of many agents, which you may start without asking. ${workflows}`,
        ]),
    "- Only one agent edits the same files. Merge what one writes in its own worktree before you finish.",
    "Say in the result which way you chose and why, in one sentence.",
  ];
  return `\n\n[way-of-working]\n${lines.join("\n")}\n`;
}
