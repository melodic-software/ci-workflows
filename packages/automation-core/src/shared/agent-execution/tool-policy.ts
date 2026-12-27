import {
  type AgentInvocation,
  type AllowedEffect,
  CANONICAL_TOOL_PERMISSIONS,
  type CanonicalToolPermission,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

export { CANONICAL_TOOL_PERMISSIONS };

export type HarnessToolMap = Readonly<Partial<Record<CanonicalToolPermission, readonly string[]>>>;

const CANONICAL_SET = new Set<string>(CANONICAL_TOOL_PERMISSIONS);
const CANONICAL_MUTATING_TOOLS: readonly string[] = Object.freeze(["edit", "write"]);

export function toolBaseName(rule: string): string {
  const paren = rule.indexOf("(");
  return (paren === -1 ? rule : rule.slice(0, paren)).trim();
}

export function resolveToolsWithMap(
  requestedTools: readonly string[],
  toolMap?: HarnessToolMap,
): readonly string[] {
  const resolved = new Set<string>();
  for (const tool of requestedTools) {
    const trimmed = tool.trim();
    if (trimmed === "") {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (CANONICAL_SET.has(lower)) {
      const mappedTools = toolMap?.[lower as CanonicalToolPermission];
      if (mappedTools !== undefined) {
        for (const mapped of mappedTools) {
          resolved.add(mapped);
        }
        continue;
      }
    }
    resolved.add(trimmed);
  }
  return Object.freeze([...resolved]);
}

export function assertAllowedEffectsMatchedForTools(
  invocation: AgentInvocation,
  allowedEffects: readonly AllowedEffect[],
  extraMutatingTools: readonly string[] = [],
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
  const mutatingTools = new Set<string>(
    [...CANONICAL_MUTATING_TOOLS, ...extraMutatingTools]
      .map((tool) => tool.trim().toLowerCase())
      .filter((tool) => tool !== ""),
  );
  for (const tool of invocation.allowedTools) {
    if (mutatingTools.has(toolBaseName(tool).toLowerCase())) {
      throw new SecurityGuardError(
        "READ_ONLY_CAPABILITY_VIOLATION",
        `tool "${tool}" is forbidden when allowedEffects are read-only`,
      );
    }
  }
}
