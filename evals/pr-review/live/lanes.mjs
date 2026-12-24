import { DEFAULT_TIMEOUT_MINUTES } from "#automation-core/agent-execution";
import {
  BUNDLED_ROOT,
  DEFAULT_STAGE_ROUTING,
  MODEL_BY_LEVEL,
  resolvePromptOrSchemaFile,
} from "#actions/run-automation-core/commands/shared.ts";

const READ_TOOLS = Object.freeze(["Read", "Grep", "Glob"]);

const DEFAULT_TOOLS = Object.freeze([]);
const LANE_TOOLS = Object.freeze({
  "code-review": {
    tools: DEFAULT_TOOLS,
    disallowedTools: ["Bash", "Edit", "Write", "WebFetch", "WebSearch"],
  },
  "security-review": {
    tools: DEFAULT_TOOLS,
    disallowedTools: ["Bash", "Edit", "Write", "WebFetch", "WebSearch"],
  },
  "merge-risk-classifier": {
    tools: READ_TOOLS,
    disallowedTools: ["Edit", "Write", "Bash", "WebFetch", "WebSearch"],
  },
});

const MAX_TURNS_SET_BY_REPO = Object.freeze({
  standards: { "code-review": 50, "security-review": 50 },
});

export const LANES = Object.freeze(Object.keys(LANE_TOOLS));

const bundledFile = (relativePath) =>
  resolvePromptOrSchemaFile(
    {
      workspaceDir: BUNDLED_ROOT,
      bundledRoot: BUNDLED_ROOT,
      allowWorkspaceOverride: false,
    },
    relativePath,
  );

export function laneSettings(lane, repo) {
  if (!LANES.includes(lane)) throw new Error(`unknown lane: ${lane}`);
  const routing = DEFAULT_STAGE_ROUTING[lane];
  return {
    stage: lane,
    model: MODEL_BY_LEVEL[routing.profile.capabilityTier],
    effort: routing.effort,
    maxTurns: MAX_TURNS_SET_BY_REPO[repo]?.[lane] ?? routing.maxTurns,
    timeoutMs: DEFAULT_TIMEOUT_MINUTES * 60_000,
    tools: [...LANE_TOOLS[lane].tools],
    allowedTools: [...READ_TOOLS],
    disallowedTools: [...LANE_TOOLS[lane].disallowedTools],
    promptPath: bundledFile(routing.prompt),
    schemaPath: bundledFile(routing.schema),
  };
}
