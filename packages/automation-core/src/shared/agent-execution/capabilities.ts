/**
 * Canonical 6-capability tool vocabulary (`read|search|edit|write|shell|web`) and
 * Zone 2 harness-specific tool mappings plus side-effect admission guards.
 */

import {
  type AgentInvocation,
  type AllowedEffect,
  CANONICAL_CAPABILITIES,
  type CanonicalCapability,
  type HarnessId,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

export { CANONICAL_CAPABILITIES };

export const HARNESS_TOOL_MAP: Readonly<
  Record<HarnessId, Readonly<Record<CanonicalCapability, readonly string[]>>>
> = Object.freeze({
  "claude-code": Object.freeze({
    read: Object.freeze(["Read"]),
    search: Object.freeze(["Grep", "Glob"]),
    edit: Object.freeze(["Edit", "MultiEdit"]),
    write: Object.freeze(["Write"]),
    shell: Object.freeze(["Bash"]),
    web: Object.freeze(["WebFetch", "WebSearch"]),
  }),
  "codex-cli": Object.freeze({
    read: Object.freeze(["read_file"]),
    search: Object.freeze(["grep_search", "find_by_name"]),
    edit: Object.freeze(["apply_patch"]),
    write: Object.freeze(["apply_patch"]),
    shell: Object.freeze(["shell"]),
    web: Object.freeze(["web_search"]),
  }),
  "gemini-cli": Object.freeze({
    read: Object.freeze(["read_file", "list_directory"]),
    search: Object.freeze(["grep_search", "glob"]),
    edit: Object.freeze(["replace"]),
    write: Object.freeze(["write_file"]),
    shell: Object.freeze(["run_shell_command"]),
    web: Object.freeze(["web_fetch", "google_web_search"]),
  }),
  opencode: Object.freeze({
    read: Object.freeze(["read", "list"]),
    search: Object.freeze(["grep", "glob"]),
    edit: Object.freeze(["edit", "patch"]),
    write: Object.freeze(["write"]),
    shell: Object.freeze(["bash"]),
    web: Object.freeze(["webfetch"]),
  }),
  "openai-compatible-http": Object.freeze({
    read: Object.freeze([]),
    search: Object.freeze([]),
    edit: Object.freeze([]),
    write: Object.freeze([]),
    shell: Object.freeze([]),
    web: Object.freeze([]),
  }),
});

const CANONICAL_SET = new Set<string>(CANONICAL_CAPABILITIES);
const MUTATING_CAPABILITIES = new Set<string>(["edit", "write"]);

/** Translates canonical capability names (`read`, `search`, ...) or concrete tool names into harness tools. */
export function resolveToolsForHarness(
  requestedTools: readonly string[],
  harness: HarnessId,
): readonly string[] {
  const table = HARNESS_TOOL_MAP[harness];
  const resolved = new Set<string>();
  for (const tool of requestedTools) {
    const trimmed = tool.trim();
    if (trimmed === "") {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (CANONICAL_SET.has(lower)) {
      for (const mapped of table[lower as CanonicalCapability]) {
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

/** Rejects `blockOutsideReads` on harnesses that lack native working-directory read enforcement. */
export function assertOutsideReadRestrictionSupported(
  invocation: AgentInvocation,
  harness: HarnessId,
): void {
  if (invocation.blockOutsideReads === true && harness !== "claude-code") {
    throw new SecurityGuardError(
      "UNSUPPORTED_OUTSIDE_READ_RESTRICTION",
      `harness "${harness}" cannot enforce blockOutsideReads`,
    );
  }
}
