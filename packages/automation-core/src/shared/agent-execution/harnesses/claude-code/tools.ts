import type { AgentInvocation, CanonicalToolPermission } from "#shared/kernel/index.ts";

import { resolveToolsWithMap, TOOL_PROFILE_PERMISSIONS } from "../../tool-policy.ts";

export const CLAUDE_SHELL = "Bash";
const CLAUDE_TOOL_MAP: Readonly<Record<CanonicalToolPermission, readonly string[]>> = Object.freeze(
  {
    read: Object.freeze(["Read"]),
    search: Object.freeze(["Grep", "Glob"]),
    edit: Object.freeze(["Edit", "MultiEdit"]),
    write: Object.freeze(["Write"]),
    shell: Object.freeze([CLAUDE_SHELL]),
    web: Object.freeze(["WebFetch", "WebSearch"]),
  },
);

export const CLAUDE_MUTATING_TOOLS: readonly string[] = Object.freeze([
  ...CLAUDE_TOOL_MAP.edit,
  ...CLAUDE_TOOL_MAP.write,
  "NotebookEdit",
]);

export function resolveClaudeTools(requestedTools: readonly string[]): readonly string[] {
  return resolveToolsWithMap(requestedTools, CLAUDE_TOOL_MAP);
}

export function applyClaudeToolProfile(invocation: AgentInvocation): AgentInvocation {
  if (invocation.toolProfile === undefined) {
    return invocation;
  }
  const hasExplicitTools =
    (invocation.tools !== undefined && invocation.tools.length > 0) ||
    invocation.allowedTools.length > 0 ||
    (invocation.disallowedTools !== undefined && invocation.disallowedTools.length > 0);
  if (hasExplicitTools) {
    return invocation;
  }
  const profile = TOOL_PROFILE_PERMISSIONS[invocation.toolProfile];
  const allowed = resolveClaudeTools(profile.allow);
  const disallowed = resolveClaudeTools(profile.deny);
  return {
    ...invocation,
    tools: allowed,
    allowedTools: allowed,
    disallowedTools: disallowed,
  };
}
