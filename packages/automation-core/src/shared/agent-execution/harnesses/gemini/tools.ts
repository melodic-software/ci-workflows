import {
  type AgentInvocation,
  type CanonicalToolPermission,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

import { resolveToolsWithMap, TOOL_PROFILE_CAPABILITIES } from "../../tool-policy.ts";

const GEMINI_WEB_TOOLS: readonly string[] = Object.freeze(["google_web_search", "web_fetch"]);

const GEMINI_SHELL_TOOLS: readonly string[] = Object.freeze(["run_shell_command"]);

const GEMINI_TOOL_MAP: Readonly<Record<CanonicalToolPermission, readonly string[]>> = Object.freeze(
  {
    read: Object.freeze(["read_file", "list_directory"]),
    search: Object.freeze(["grep_search", "glob"]),
    edit: Object.freeze(["replace"]),
    write: Object.freeze(["write_file"]),
    shell: GEMINI_SHELL_TOOLS,
    web: GEMINI_WEB_TOOLS,
  },
);

export const GEMINI_MUTATING_TOOLS: readonly string[] = Object.freeze([
  ...GEMINI_TOOL_MAP.edit,
  ...GEMINI_TOOL_MAP.write,
]);

const GEMINI_READONLY_CORE_TOOLS: readonly string[] = Object.freeze([
  ...GEMINI_TOOL_MAP.read,
  ...GEMINI_TOOL_MAP.search,
]);

const GEMINI_WORKSPACE_EDIT_CORE_TOOLS: readonly string[] = Object.freeze([
  ...GEMINI_TOOL_MAP.read,
  ...GEMINI_TOOL_MAP.search,
  ...GEMINI_TOOL_MAP.edit,
  ...GEMINI_TOOL_MAP.write,
  ...GEMINI_TOOL_MAP.shell,
]);

export function resolveGeminiTools(requestedTools: readonly string[]): readonly string[] {
  return resolveToolsWithMap(requestedTools, GEMINI_TOOL_MAP);
}

export interface GeminiToolPolicy {
  readonly coreTools: readonly string[];
  readonly excludedTools: readonly string[];
}

function defaultCoreToolsForMode(
  invocation: AgentInvocation,
  isReadOnly: boolean,
): readonly string[] {
  if (invocation.toolProfile !== undefined) {
    return resolveGeminiTools(TOOL_PROFILE_CAPABILITIES[invocation.toolProfile].allow);
  }
  return isReadOnly ? GEMINI_READONLY_CORE_TOOLS : GEMINI_WORKSPACE_EDIT_CORE_TOOLS;
}

function applyReadOnlyRestrictions(
  requestedCore: readonly string[],
  hasExplicitAllowed: boolean,
  disallowed: Set<string>,
): void {
  for (const forbidden of [...GEMINI_MUTATING_TOOLS, ...GEMINI_SHELL_TOOLS]) {
    if (hasExplicitAllowed && requestedCore.includes(forbidden)) {
      throw new SecurityGuardError(
        "READ_ONLY_CAPABILITY_VIOLATION",
        `gemini driver refuses tool "${forbidden}" in read-only mode`,
      );
    }
    disallowed.add(forbidden);
  }
}

export function resolveGeminiToolPolicy(
  invocation: AgentInvocation,
  isReadOnly: boolean,
): GeminiToolPolicy {
  const disallowed = new Set(resolveGeminiTools(invocation.disallowedTools ?? []));
  if (invocation.toolProfile !== undefined) {
    for (const denied of resolveGeminiTools(
      TOOL_PROFILE_CAPABILITIES[invocation.toolProfile].deny,
    )) {
      disallowed.add(denied);
    }
  }
  const hasExplicitAllowed = invocation.allowedTools.length > 0;
  const requestedCore = hasExplicitAllowed
    ? resolveGeminiTools(invocation.allowedTools)
    : defaultCoreToolsForMode(invocation, isReadOnly);

  if (isReadOnly) {
    applyReadOnlyRestrictions(requestedCore, hasExplicitAllowed, disallowed);
  }

  const allowExplicitWeb = invocation.toolProfile === undefined && hasExplicitAllowed;
  for (const webTool of GEMINI_WEB_TOOLS) {
    if (!allowExplicitWeb || !requestedCore.includes(webTool)) {
      disallowed.add(webTool);
    }
  }

  const coreTools = requestedCore.filter((tool) => !disallowed.has(tool));
  return Object.freeze({
    coreTools: Object.freeze(coreTools),
    excludedTools: Object.freeze([...disallowed]),
  });
}
