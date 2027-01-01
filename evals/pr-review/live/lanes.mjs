import fs from "node:fs";
import path from "node:path";

import {
  BUNDLED_ROOT,
  DEFAULT_STAGE_ROUTING,
  MODEL_BY_LEVEL,
  resolvePromptOrSchemaFile,
} from "#actions/run-automation-core/commands/shared.ts";
import { DEFAULT_TIMEOUT_MINUTES } from "#automation-core/agent-execution";
import {
  loadConfig,
  STAGE_MAX_TURNS_RANGE,
  STAGE_TIMEOUT_MINUTES_RANGE,
} from "#automation-core/config";

const READ_TOOLS = Object.freeze(["Read", "Grep", "Glob"]);
export const SPEC_LANE = "spec-verify";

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
  [SPEC_LANE]: {
    tools: [...READ_TOOLS, "WebFetch", "WebSearch", "Bash"],
    allowedTools: [...READ_TOOLS, "Bash"],
    disallowedTools: [],
    permissionMode: "auto",
  },
});

const FALLBACK_MAX_TURNS_BY_REPO = Object.freeze({
  standards: { "code-review": 50, "security-review": 50 },
});

export const ALL_LANES = Object.freeze(Object.keys(LANE_TOOLS));
export const LANES = Object.freeze(ALL_LANES.filter((lane) => lane !== SPEC_LANE));

const bundledFile = (relativePath) =>
  resolvePromptOrSchemaFile(
    { workspaceDir: BUNDLED_ROOT, bundledRoot: BUNDLED_ROOT, allowWorkspaceOverride: false },
    relativePath,
  );

function readConfiguredStage(configPath, lane) {
  const jsonText = fs.readFileSync(configPath, "utf8");
  try {
    return loadConfig({ jsonText }).execution.stages[lane];
  } catch {
    return readStageWithoutSchema(jsonText, lane);
  }
}

function readStageWithoutSchema(jsonText, lane) {
  try {
    const config = JSON.parse(jsonText);
    const stage = config?.stages?.[lane];
    const executionStage = config?.execution?.stages?.[lane];
    return {
      maxTurns: stage?.maxTurns ?? executionStage?.maxTurns,
      timeoutMinutes: stage?.timeoutMinutes ?? executionStage?.timeoutMinutes,
    };
  } catch {
    return undefined;
  }
}

function readRepoStageBudget(lane, repo, repoDir) {
  const stages = [
    ...(repoDir ? [path.join(repoDir, "automation.json")] : []),
    ...(repo === "ci-workflows" ? [path.join(BUNDLED_ROOT, "automation.json")] : []),
  ]
    .filter((configPath) => fs.existsSync(configPath))
    .map((configPath) => readConfiguredStage(configPath, lane));
  const firstInRange = (field, { min, max }) =>
    stages
      .map((stage) => stage?.[field])
      .find((value) => Number.isSafeInteger(value) && value >= min && value <= max);
  return {
    maxTurns:
      firstInRange("maxTurns", STAGE_MAX_TURNS_RANGE) ?? FALLBACK_MAX_TURNS_BY_REPO[repo]?.[lane],
    timeoutMinutes: firstInRange("timeoutMinutes", STAGE_TIMEOUT_MINUTES_RANGE),
  };
}

export function laneSettings(lane, repo, { repoDir } = {}) {
  if (!ALL_LANES.includes(lane)) throw new Error(`unknown lane: ${lane}`);
  const routing = DEFAULT_STAGE_ROUTING[lane];
  const budget = readRepoStageBudget(lane, repo, repoDir);
  const { tools, allowedTools = READ_TOOLS, disallowedTools, permissionMode } = LANE_TOOLS[lane];
  return {
    stage: lane,
    model: MODEL_BY_LEVEL[routing.profile.capabilityTier],
    effort: routing.effort,
    maxTurns: budget.maxTurns ?? routing.maxTurns,
    timeoutMs: (budget.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000,
    tools: [...tools],
    allowedTools: [...allowedTools],
    disallowedTools: [...disallowedTools],
    ...(permissionMode && { permissionMode }),
    promptPath: bundledFile(routing.prompt),
    schemaPath: bundledFile(routing.schema),
  };
}
