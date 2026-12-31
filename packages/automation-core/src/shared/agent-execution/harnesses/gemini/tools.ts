import {
  type AgentInvocation,
  type CanonicalToolPermission,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

import { resolveToolsWithMap, TOOL_PROFILE_PERMISSIONS, toolBaseName } from "../../tool-policy.ts";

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

const KNOWN_GEMINI_TOOLS: ReadonlySet<string> = new Set([
  ...GEMINI_TOOL_MAP.read,
  ...GEMINI_TOOL_MAP.search,
  ...GEMINI_TOOL_MAP.edit,
  ...GEMINI_TOOL_MAP.write,
  ...GEMINI_TOOL_MAP.shell,
  ...GEMINI_TOOL_MAP.web,
  "read_many_files",
]);

export const GEMINI_MUTATING_TOOLS: readonly string[] = Object.freeze([
  ...GEMINI_TOOL_MAP.edit,
  ...GEMINI_TOOL_MAP.write,
]);

const GEMINI_READONLY_CORE_TOOLS: readonly string[] = Object.freeze([
  ...GEMINI_TOOL_MAP.read,
  ...GEMINI_TOOL_MAP.search,
  ...GEMINI_TOOL_MAP.web,
]);

const GEMINI_WORKSPACE_EDIT_CORE_TOOLS: readonly string[] = Object.freeze([
  ...GEMINI_READONLY_CORE_TOOLS,
  ...GEMINI_TOOL_MAP.edit,
  ...GEMINI_TOOL_MAP.write,
]);

export function resolveGeminiTools(requestedTools: readonly string[]): readonly string[] {
  return resolveToolsWithMap(requestedTools, GEMINI_TOOL_MAP);
}

export interface GeminiToolPolicy {
  readonly coreTools: readonly string[];
  readonly excludedTools: readonly string[];
  readonly preapprovedTools: readonly string[];
  readonly includesShell: boolean;
}

function assertKnownGeminiTools(tools: readonly string[]): void {
  const unknown = tools.filter((tool) => !KNOWN_GEMINI_TOOLS.has(toolBaseName(tool)));
  if (unknown.length > 0) {
    throw new SecurityGuardError(
      "HARNESS_CAPABILITY_UNSUPPORTED",
      `gemini driver refuses unknown or harness-specific tools: ${unknown.join(", ")}`,
    );
  }
}

function defaultCoreToolsForMode(
  invocation: AgentInvocation,
  isReadOnly: boolean,
): readonly string[] {
  if (invocation.toolProfile === "readonly-inspect") {
    return GEMINI_READONLY_CORE_TOOLS;
  }
  if (invocation.toolProfile === "workspace-edit") {
    return GEMINI_WORKSPACE_EDIT_CORE_TOOLS;
  }
  return isReadOnly ? GEMINI_READONLY_CORE_TOOLS : GEMINI_WORKSPACE_EDIT_CORE_TOOLS;
}

function applyReadOnlyRestrictions(
  requestedCore: readonly string[],
  hasExplicitAllowed: boolean,
  disallowed: Set<string>,
): void {
  for (const forbidden of [...GEMINI_MUTATING_TOOLS, ...GEMINI_SHELL_TOOLS]) {
    if (hasExplicitAllowed && requestedCore.some((tool) => toolBaseName(tool) === forbidden)) {
      throw new SecurityGuardError(
        "READ_ONLY_CAPABILITY_VIOLATION",
        `gemini driver refuses tool "${forbidden}" in read-only mode`,
      );
    }
    disallowed.add(forbidden);
  }
}

function excludeUnrequestedTools(
  candidates: readonly string[],
  requestedCore: readonly string[],
  allowExplicit: boolean,
  disallowed: Set<string>,
): void {
  for (const candidate of candidates) {
    const requested = requestedCore.some((tool) => toolBaseName(tool) === candidate);
    if (!allowExplicit || !requested) {
      disallowed.add(candidate);
    }
  }
}

export function resolveGeminiToolPolicy(
  invocation: AgentInvocation,
  isReadOnly: boolean,
): GeminiToolPolicy {
  const disallowed = new Set(resolveGeminiTools(invocation.disallowedTools ?? []));
  if (invocation.toolProfile !== undefined) {
    for (const denied of resolveGeminiTools(
      TOOL_PROFILE_PERMISSIONS[invocation.toolProfile].deny,
    )) {
      disallowed.add(denied);
    }
  }
  const hasExplicitAllowed = invocation.allowedTools.length > 0;
  const requestedCore = hasExplicitAllowed
    ? resolveGeminiTools(invocation.allowedTools)
    : defaultCoreToolsForMode(invocation, isReadOnly);
  assertKnownGeminiTools(requestedCore);
  assertKnownGeminiTools([...disallowed]);

  if (isReadOnly) {
    applyReadOnlyRestrictions(requestedCore, hasExplicitAllowed, disallowed);
  }

  const allowExplicit = invocation.toolProfile === undefined && hasExplicitAllowed;
  excludeUnrequestedTools(GEMINI_WEB_TOOLS, requestedCore, true, disallowed);
  excludeUnrequestedTools(
    GEMINI_SHELL_TOOLS,
    requestedCore,
    !isReadOnly && allowExplicit,
    disallowed,
  );

  const coreTools = requestedCore.filter((tool) => !disallowed.has(toolBaseName(tool)));
  const includesShell = coreTools.some((tool) => GEMINI_SHELL_TOOLS.includes(toolBaseName(tool)));
  return Object.freeze({
    coreTools: Object.freeze(coreTools),
    excludedTools: Object.freeze([...disallowed]),
    // Why: without a person to confirm it, plan mode refuses web_fetch. The tool itself refuses private addresses.
    // https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/policy/policies/plan.toml
    preapprovedTools: Object.freeze(
      coreTools.filter((tool) => GEMINI_WEB_TOOLS.includes(toolBaseName(tool))),
    ),
    includesShell,
  });
}
