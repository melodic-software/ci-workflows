import fs from "node:fs";
import path from "node:path";

import {
  BUNDLED_ROOT,
  DEFAULT_STAGE_ROUTING,
  MODEL_BY_LEVEL,
  resolvePromptOrSchemaFile,
} from "#actions/run-automation-core/commands/shared.ts";
import { DEFAULT_TIMEOUT_MINUTES } from "#automation-core/agent-execution";
import { loadConfig } from "#automation-core/config";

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

const FALLBACK_MAX_TURNS_BY_REPO = Object.freeze({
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

function readConfiguredMaxTurns(configPath, lane) {
  const jsonText = fs.readFileSync(configPath, "utf8");
  try {
    return loadConfig({ jsonText }).execution.stages[lane]?.maxTurns;
  } catch {
    return readMaxTurnsWithoutSchema(jsonText, lane);
  }
}

function readMaxTurnsWithoutSchema(jsonText, lane) {
  try {
    const config = JSON.parse(jsonText);
    return config?.execution?.stages?.[lane]?.maxTurns ?? config?.stages?.[lane]?.maxTurns;
  } catch {
    return undefined;
  }
}

function readRepoAutomationMaxTurns(lane, repo, repoDir) {
  const candidates = [
    ...(repoDir ? [path.join(repoDir, "automation.json")] : []),
    ...(repo === "ci-workflows" ? [path.join(BUNDLED_ROOT, "automation.json")] : []),
  ];
  for (const configPath of candidates) {
    if (!fs.existsSync(configPath)) continue;
    const stageMax = readConfiguredMaxTurns(configPath, lane);
    if (Number.isSafeInteger(stageMax) && stageMax >= 1) {
      return stageMax;
    }
  }
  return FALLBACK_MAX_TURNS_BY_REPO[repo]?.[lane];
}

export function laneSettings(lane, repo, { repoDir } = {}) {
  if (!LANES.includes(lane)) throw new Error(`unknown lane: ${lane}`);
  const routing = DEFAULT_STAGE_ROUTING[lane];
  const repoMaxTurns = readRepoAutomationMaxTurns(lane, repo, repoDir);
  return {
    stage: lane,
    model: MODEL_BY_LEVEL[routing.profile.capabilityTier],
    effort: routing.effort,
    maxTurns: repoMaxTurns ?? routing.maxTurns,
    timeoutMs: DEFAULT_TIMEOUT_MINUTES * 60_000,
    tools: [...LANE_TOOLS[lane].tools],
    allowedTools: [...READ_TOOLS],
    disallowedTools: [...LANE_TOOLS[lane].disallowedTools],
    promptPath: bundledFile(routing.prompt),
    schemaPath: bundledFile(routing.schema),
  };
}
