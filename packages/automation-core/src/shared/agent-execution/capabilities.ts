/**
 * Canonical 6-capability tool vocabulary (`read|search|edit|write|shell|web`) and
 * its Claude Code tool mapping plus side-effect admission guards.
 */

import {
  type AgentInvocation,
  type AllowedEffect,
  CANONICAL_CAPABILITIES,
  type CanonicalCapability,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

export { CANONICAL_CAPABILITIES };

const TOOL_MAP: Readonly<Record<CanonicalCapability, readonly string[]>> =
  Object.freeze({
    read: Object.freeze(["Read"]),
    search: Object.freeze(["Grep", "Glob"]),
    edit: Object.freeze(["Edit", "MultiEdit"]),
    write: Object.freeze(["Write"]),
    shell: Object.freeze(["Bash"]),
    web: Object.freeze(["WebFetch", "WebSearch"]),
  });

const CANONICAL_SET = new Set<string>(CANONICAL_CAPABILITIES);
const MUTATING_CAPABILITIES = new Set<string>(["edit", "write"]);

/** Translates canonical capability names (`read`, `search`, ...) or concrete tool names into Claude Code tools. */
export function resolveToolsForHarness(
  requestedTools: readonly string[],
): readonly string[] {
  const resolved = new Set<string>();
  for (const tool of requestedTools) {
    const trimmed = tool.trim();
    if (trimmed === "") {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (CANONICAL_SET.has(lower)) {
      for (const mapped of TOOL_MAP[lower as CanonicalCapability]) {
        resolved.add(mapped);
      }
      continue;
    }
    resolved.add(trimmed);
  }
  return Object.freeze([...resolved]);
}

/** Rejects bypass permission modes and enforces read-only effect bounds on tool selection. */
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
  const hasWriteEffect = allowedEffects.some(
    (effect) => effect !== "read-only",
  );
  if (hasWriteEffect) {
    return;
  }
  for (const tool of invocation.allowedTools) {
    if (MUTATING_CAPABILITIES.has(tool.trim().toLowerCase())) {
      throw new SecurityGuardError(
        "READ_ONLY_CAPABILITY_VIOLATION",
        `tool "${tool}" is forbidden when allowedEffects are read-only`,
      );
    }
  }
}
