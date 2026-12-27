import type { CanonicalToolPermission } from "#shared/kernel/index.ts";

import { resolveToolsWithMap } from "../../tool-policy.ts";

const CLAUDE_TOOL_MAP: Readonly<Record<CanonicalToolPermission, readonly string[]>> = Object.freeze(
  {
    read: Object.freeze(["Read"]),
    search: Object.freeze(["Grep", "Glob"]),
    edit: Object.freeze(["Edit", "MultiEdit"]),
    write: Object.freeze(["Write"]),
    shell: Object.freeze(["Bash"]),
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
