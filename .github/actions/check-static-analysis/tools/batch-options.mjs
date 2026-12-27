import { STATIC_ANALYSIS_TOOLS } from "#automation-core/checks";
import { FILE_SCOPED_STATIC_ANALYSIS_TOOLS } from "#automation-core/config";
import { mergeActionOptions } from "#scripts/merge-action-options";

import { DEFAULT_RATCHET_CONFIG, envKeyForTool } from "./batch-settings.mjs";

function readRawToolsArgument(argv, env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--tools=") || arg.startsWith("--tool=")) {
      return arg.slice(arg.indexOf("=") + 1);
    }
    if ((arg === "--tools" || arg === "--tool") && i + 1 < argv.length) {
      return argv[i + 1] ?? "";
    }
  }
  return (env.STATIC_ANALYSIS_TOOLS || env.STATIC_ANALYSIS_TOOL || "").trim();
}

export function parseRequestedTools(argv, env = process.env) {
  const raw = readRawToolsArgument(argv, env);
  const seen = new Set();
  const tools = [];
  for (const part of raw.split(",")) {
    const tool = part.trim();
    if (!tool) continue;
    if (!STATIC_ANALYSIS_TOOLS.includes(tool)) {
      throw new Error(`unsupported tool "${tool}"`);
    }
    if (!seen.has(tool)) {
      seen.add(tool);
      tools.push(tool);
    }
  }
  if (tools.length === 0) throw new Error(`unsupported tool "${raw}"`);
  return tools;
}

const STATIC_ANALYSIS_OPTION_SPECS = [
  { key: "tool", envVar: "STATIC_ANALYSIS_TOOL", defaultValue: "" },
  { key: "tools", envVar: "STATIC_ANALYSIS_TOOLS", defaultValue: "" },
  { key: "mode", envVar: "STATIC_ANALYSIS_MODE", defaultValue: "auto" },
  ...STATIC_ANALYSIS_TOOLS.flatMap((tool) => [
    {
      key: `${tool}-enabled`,
      envVar: `STATIC_ANALYSIS_ENABLED_${envKeyForTool(tool)}`,
      defaultValue: "true",
    },
    {
      key: `${tool}-mode`,
      envVar: `STATIC_ANALYSIS_MODE_${envKeyForTool(tool)}`,
      defaultValue: "",
    },
  ]),
  {
    key: "biome-include-plugins",
    envVar: "INCLUDE_PLUGINS",
    defaultValue: "true",
  },
  {
    key: "include-plugins",
    envVar: "INCLUDE_PLUGINS",
    defaultValue: "true",
  },
  ...FILE_SCOPED_STATIC_ANALYSIS_TOOLS.map((tool) => ({
    key: `${tool}-exclude`,
    envVar: `STATIC_ANALYSIS_EXCLUDE_${envKeyForTool(tool)}`,
    defaultValue: "",
  })),
  {
    key: "ratchet-config",
    envVar: "RATCHET_CONFIG",
    defaultValue: DEFAULT_RATCHET_CONFIG,
  },
  {
    key: "base-ref",
    envVar: "BASE_REF",
    defaultEnvVar: "OPT_DEFAULT_BASE_REF",
  },
];

export function resolveStaticAnalysisEnv(env = process.env) {
  return mergeActionOptions({
    env,
    specs: STATIC_ANALYSIS_OPTION_SPECS,
    forbiddenKeys: ["token"],
  });
}
