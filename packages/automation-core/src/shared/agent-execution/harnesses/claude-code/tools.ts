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

/** Every run names its tools: Claude Code loads all of them, web and shell included, when none is named. */
export function resolveClaudeLoadedTools(
  invocation: Pick<AgentInvocation, "tools" | "allowedTools">,
): readonly string[] {
  if (invocation.tools !== undefined) return resolveClaudeTools(invocation.tools);
  const allowed = [...new Set(resolveClaudeTools(invocation.allowedTools).map(toolBaseName))];
  return allowed.length > 0 ? allowed : DEFAULT_LOADED_TOOLS;
}

const TOOLS_TO_NAME = Object.freeze([CLAUDE_SHELL, "PowerShell", "WebFetch"]);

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
  return (
    resolveClaudeLoadedTools(invocation).includes(CLAUDE_SHELL) && !denied.includes(CLAUDE_SHELL)
  );
}

export function confinesReads(
  invocation: Pick<
    AgentInvocation,
    "tools" | "allowedTools" | "disallowedTools" | "blockOutsideReads"
  >,
): boolean {
  return invocation.blockOutsideReads === true || !loadsShell(invocation);
}

/** A rule without a path lets the tool write anywhere: https://code.claude.com/docs/en/permissions#read-and-edit */
export function limitEditsToDir(tools: readonly string[], dir: string): readonly string[] {
  const rule = `Edit(/${dir}/**)`;
  return [...new Set(tools.map((tool) => (CLAUDE_MUTATING_TOOLS.includes(tool) ? rule : tool)))];
}

const RESEARCH_PROFILE = "readonly-research";

const researchesWeb = (invocation: AgentInvocation): boolean =>
  invocation.toolProfile === RESEARCH_PROFILE;

// WebFetch connects to private addresses unless a rule denies them. Rule syntax:
// https://code.claude.com/docs/en/permissions#webfetch
const PRIVATE_FETCH_DENY_RULES: readonly string[] = Object.freeze(
  [
    "localhost",
    "*.localhost",
    "0.*.*.*",
    "10.*.*.*",
    "100.*.*.*",
    "127.*.*.*",
    "168.63.129.16",
    "169.254.*.*",
    "172.*.*.*",
    "192.168.*.*",
    "*.internal",
    "*.local",
  ].map((host) => `WebFetch(domain:${host})`),
);

export function resolveWebLimits(invocation: AgentInvocation): {
  readonly denyRules: readonly string[];
  readonly env: Readonly<Record<string, string>>;
} {
  if (!researchesWeb(invocation)) return { denyRules: [], env: {} };
  return {
    // Agent(web-fetch): https://code.claude.com/docs/en/tools-reference#turn-off-the-web-fetch-subagent
    denyRules: ["Agent(web-fetch)", ...PRIVATE_FETCH_DENY_RULES],
    env: {
      // Why: the scrub turns auto mode off, and research has no shell or hook that needs it.
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0",
      // Why: an artifact is a page that the agent publishes itself.
      CLAUDE_CODE_DISABLE_ARTIFACT: "1",
    },
  };
}

function assertNoWebTools(invocation: AgentInvocation): void {
  const requested = resolveClaudeTools([...(invocation.tools ?? []), ...invocation.allowedTools]);
  const web = requested.filter((tool) => CLAUDE_TOOL_MAP.web.includes(toolBaseName(tool)));
  if (web.length > 0) {
    throw new SecurityGuardError(
      "WEB_TOOLS_NEED_RESEARCH_PROFILE",
      `claude-code driver refuses ${web.join(", ")}: only toolProfile "${RESEARCH_PROFILE}" may read the web, because it also removes the shell and has auto mode check each request`,
    );
  }
}

export function applyClaudeToolProfile(invocation: AgentInvocation): AgentInvocation {
  const hasExplicitTools =
    (invocation.tools?.length ?? 0) > 0 ||
    invocation.allowedTools.length > 0 ||
    (invocation.disallowedTools?.length ?? 0) > 0;
  if (invocation.toolProfile === undefined || hasExplicitTools) {
    if (researchesWeb(invocation)) {
      throw new SecurityGuardError(
        "RESEARCH_PROFILE_WITH_TOOL_LISTS",
        `claude-code driver refuses tool lists together with toolProfile "${RESEARCH_PROFILE}"`,
      );
    }
    assertNoWebTools(invocation);
    return invocation;
  }
  const profile = TOOL_PROFILE_PERMISSIONS[invocation.toolProfile];
  const allowed = resolveClaudeTools(profile.allow);
  const resolved = {
    ...invocation,
    tools: allowed,
    allowedTools: allowed,
    disallowedTools: resolveClaudeTools(profile.deny),
  };
  if (!researchesWeb(invocation)) return resolved;
  return {
    ...resolved,
    // An allowed tool skips the auto mode check: https://code.claude.com/docs/en/permission-modes
    allowedTools: allowed.filter((tool) => !CLAUDE_TOOL_MAP.web.includes(tool)),
    permissionMode: "auto",
    blockOutsideReads: true,
  };
}
