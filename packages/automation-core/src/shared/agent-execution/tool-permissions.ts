import {
  type AgentInvocation,
  type AllowedEffect,
  CANONICAL_TOOL_PERMISSIONS,
  type CanonicalToolPermission,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

export { CANONICAL_TOOL_PERMISSIONS };

const TOOL_MAP: Readonly<Record<CanonicalToolPermission, readonly string[]>> = Object.freeze({
  read: Object.freeze(["Read"]),
  search: Object.freeze(["Grep", "Glob"]),
  edit: Object.freeze(["Edit", "MultiEdit"]),
  write: Object.freeze(["Write"]),
  shell: Object.freeze(["Bash"]),
  web: Object.freeze(["WebFetch", "WebSearch"]),
});

const CANONICAL_SET = new Set<string>(CANONICAL_TOOL_PERMISSIONS);
const MUTATING_TOOLS = new Set(
  ["edit", "write", ...TOOL_MAP.edit, ...TOOL_MAP.write, "NotebookEdit"].map((tool) =>
    tool.toLowerCase(),
  ),
);

export function toolBaseName(rule: string): string {
  const paren = rule.indexOf("(");
  return (paren === -1 ? rule : rule.slice(0, paren)).trim();
}

export function resolveToolsForHarness(requestedTools: readonly string[]): readonly string[] {
  const resolved = new Set<string>();
  for (const tool of requestedTools) {
    const trimmed = tool.trim();
    if (trimmed === "") {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (CANONICAL_SET.has(lower)) {
      for (const mapped of TOOL_MAP[lower as CanonicalToolPermission]) {
        resolved.add(mapped);
      }
      continue;
    }
    resolved.add(trimmed);
  }
  return Object.freeze([...resolved]);
}

export function assertAllowedEffectsMatched(
  invocation: AgentInvocation,
  allowedEffects: readonly AllowedEffect[],
): void {
  if (invocation.permissionMode === "bypassPermissions") {
    throw new SecurityGuardError(
      "BYPASS_PERMISSIONS_FORBIDDEN",
      "permissionMode 'bypassPermissions' is permanently forbidden",
    );
  }
  const hasWriteEffect = allowedEffects.some((effect) => effect !== "read-only");
  if (hasWriteEffect) {
    return;
  }
  for (const tool of invocation.allowedTools) {
    if (MUTATING_TOOLS.has(toolBaseName(tool).toLowerCase())) {
      throw new SecurityGuardError(
        "READ_ONLY_CAPABILITY_VIOLATION",
        `tool "${tool}" is forbidden when allowedEffects are read-only`,
      );
    }
  }
}
