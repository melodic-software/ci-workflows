import {
  type AgentInvocation,
  type CanonicalToolPermission,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

import { resolveToolsWithMap, TOOL_PROFILE_PERMISSIONS, toolBaseName } from "../../tool-policy.ts";

const CLAUDE_SHELL = "Bash";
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

const DEFAULT_LOADED_TOOLS: readonly string[] = Object.freeze(["Read", "Grep", "Glob"]);

export function resolveClaudeLoadedTools(
  invocation: Pick<AgentInvocation, "tools" | "allowedTools">,
): readonly string[] {
  if (invocation.tools !== undefined) return resolveClaudeTools(invocation.tools);
  const allowed = [...new Set(resolveClaudeTools(invocation.allowedTools).map(toolBaseName))];
  return allowed.length > 0 ? allowed : DEFAULT_LOADED_TOOLS;
}

const SHELL_TOOLS: readonly string[] = Object.freeze([CLAUDE_SHELL, "PowerShell"]);
export const isShellTool = (rule: string): boolean => SHELL_TOOLS.includes(toolBaseName(rule));
const TOOLS_TO_NAME: readonly string[] = Object.freeze([...SHELL_TOOLS, ...CLAUDE_TOOL_MAP.web]);

export function assertPowerfulToolsNamed(
  invocation: Pick<AgentInvocation, "tools" | "allowedTools">,
): void {
  const loaded = new Set(resolveClaudeTools(invocation.tools ?? []));
  const missing = [
    ...new Set(
      resolveClaudeTools(invocation.allowedTools)
        .map(toolBaseName)
        .filter((tool) => TOOLS_TO_NAME.includes(tool) && !loaded.has(tool)),
    ),
  ];
  if (missing.length > 0) {
    throw new SecurityGuardError(
      "ALLOWED_TOOL_NOT_LOADED",
      `claude-code driver refuses allowedTools ${missing.join(", ")} without naming them in tools: only the tools named there are loaded, so the agent would run without them`,
    );
  }
}

export function loadsShell(
  invocation: Pick<AgentInvocation, "tools" | "allowedTools" | "disallowedTools">,
): boolean {
  const denied = resolveClaudeTools(invocation.disallowedTools ?? []);
  return resolveClaudeLoadedTools(invocation).some(
    (tool) => isShellTool(tool) && !denied.includes(toolBaseName(tool)),
  );
}

export function opensAllHosts(
  invocation: Pick<AgentInvocation, "permissionMode" | "sandbox">,
): boolean {
  return invocation.permissionMode === "auto" && invocation.sandbox.mode !== "external";
}

export function resolveClaudeAllowRules(
  invocation: Pick<AgentInvocation, "allowedTools" | "permissionMode" | "sandbox">,
): readonly string[] {
  const rules = resolveClaudeTools(invocation.allowedTools);
  // Why: a rule for some commands, such as Bash(curl *), skips the auto mode check. Measured with Claude Code 2.1.358.
  return opensAllHosts(invocation) ? rules.filter((rule) => !isShellTool(rule)) : rules;
}

export function confinesReads(
  invocation: Pick<
    AgentInvocation,
    "tools" | "allowedTools" | "disallowedTools" | "blockOutsideReads"
  >,
): boolean {
  return invocation.blockOutsideReads === true || !loadsShell(invocation);
}

export function limitEditsToDir(tools: readonly string[], dir: string): readonly string[] {
  const rule = `Edit(/${dir}/**)`;
  return [...new Set(tools.map((tool) => (CLAUDE_MUTATING_TOOLS.includes(tool) ? rule : tool)))];
}

const RESEARCH_PROFILE = "readonly-research";

const isWebTool = (rule: string): boolean => CLAUDE_TOOL_MAP.web.includes(toolBaseName(rule));

function loadsWeb(
  invocation: Pick<AgentInvocation, "tools" | "allowedTools" | "disallowedTools">,
): boolean {
  const denied = resolveClaudeTools(invocation.disallowedTools ?? []);
  return resolveClaudeLoadedTools(invocation).some(
    (tool) => isWebTool(tool) && !denied.includes(tool),
  );
}

// Why: the sandbox reads no wildcard inside an address, so it refuses the shell only the names and the full addresses. The runner's firewall refuses it the ranges.
export const WEB_DENY_RULES: readonly string[] = Object.freeze([
  "Agent(web-fetch)",
  ...[
    "localhost",
    "*.localhost",
    "0.*.*.*",
    "10.*.*.*",
    "100.*.*.*",
    "127.*.*.*",
    "168.63.129.16",
    "169.254.*.*",
    "169.254.169.254",
    "172.*.*.*",
    "192.168.*.*",
    "*.internal",
    "*.local",
  ].map((host) => `WebFetch(domain:${host})`),
]);

function withCheckedWeb(invocation: AgentInvocation): AgentInvocation {
  if (!loadsWeb(invocation)) return invocation;
  const mode = invocation.permissionMode ?? "auto";
  const allowed = resolveClaudeTools(invocation.allowedTools).filter(isWebTool);
  const problems = [
    ...(mode === "auto" ? [] : [`permission mode "${mode}"`]),
    ...(allowed.length === 0 ? [] : [`allowedTools ${allowed.join(", ")}`]),
    // Why: the credential scrub that protects an unsandboxed shell turns auto mode off.
    ...(loadsShell(invocation) && invocation.sandbox.mode === "external"
      ? ["a shell without the sandbox"]
      : []),
  ];
  if (problems.length > 0) {
    throw new SecurityGuardError(
      "WEB_TOOLS_NEED_AUTO_MODE",
      `claude-code driver refuses web tools with ${problems.join(" and ")}: auto mode would not check the web requests`,
    );
  }
  return { ...invocation, permissionMode: mode };
}

export function applyClaudeToolProfile(invocation: AgentInvocation): AgentInvocation {
  const isResearch = invocation.toolProfile === RESEARCH_PROFILE;
  const hasExplicitTools =
    (invocation.tools?.length ?? 0) > 0 ||
    invocation.allowedTools.length > 0 ||
    (invocation.disallowedTools?.length ?? 0) > 0;
  if (invocation.toolProfile === undefined || hasExplicitTools) {
    if (isResearch) {
      throw new SecurityGuardError(
        "RESEARCH_PROFILE_WITH_TOOL_LISTS",
        `claude-code driver refuses tool lists together with toolProfile "${RESEARCH_PROFILE}"`,
      );
    }
    return withCheckedWeb(invocation);
  }
  const profile = TOOL_PROFILE_PERMISSIONS[invocation.toolProfile];
  const tools = resolveClaudeTools(profile.allow);
  return withCheckedWeb({
    ...invocation,
    tools,
    allowedTools: tools.filter((tool) => !isWebTool(tool)),
    disallowedTools: resolveClaudeTools(profile.deny),
    ...(isResearch ? { blockOutsideReads: true } : {}),
  });
}
