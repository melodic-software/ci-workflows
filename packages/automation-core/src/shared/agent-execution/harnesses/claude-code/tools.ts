import {
  type AgentInvocation,
  type CanonicalToolPermission,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

import { resolveToolsWithMap, TOOL_PROFILE_PERMISSIONS, toolBaseName } from "../../tool-policy.ts";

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

const RESEARCH_PROFILE = "readonly-research";

export const researchesWeb = (invocation: AgentInvocation): boolean =>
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
