import fs from "node:fs";
import path from "node:path";

import { requireStaticAnalysisExclusions } from "#automation-core/config";
import { parseOptionsObject } from "#scripts/merge-action-options";

import { writeError } from "./step-log.mjs";
import {
  normalizeModeValue,
  parseJson,
  RATCHETS_FORMAT,
  readBaseAndHead,
  rejectRatchetModes,
} from "./strictest-limits.mjs";

export const DEFAULT_RATCHET_CONFIG = ".github/static-analysis-ratchets.json";

export const envKeyForTool = (tool) => tool.toUpperCase().replaceAll("-", "_");

function readStaticAnalysisTools(checks) {
  const tools = {};
  const saTools = checks.staticAnalysis?.tools;
  if (!saTools || typeof saTools !== "object") return tools;
  for (const [tool, entry] of Object.entries(saTools)) {
    if (!entry || typeof entry !== "object") continue;
    const mode = normalizeModeValue(entry.mode);
    tools[tool] = {
      ...(typeof entry.enabled === "boolean" ? { enabled: entry.enabled } : {}),
      ...(mode ? { mode } : {}),
      ...(typeof entry.includePlugins === "boolean"
        ? { includePlugins: entry.includePlugins }
        : {}),
      ...(Array.isArray(entry.exclude) ? { exclude: entry.exclude } : {}),
    };
  }
  return tools;
}

function automationConfigPaths(configPath) {
  return configPath ? [configPath] : ["automation.json", ".github/automation.json"];
}

function parseAutomationConfig(document) {
  const checks = document?.checks;
  if (!checks || typeof checks !== "object") return { tools: {} };
  return {
    mode: normalizeModeValue(checks.staticAnalysis?.mode),
    tools: readStaticAnalysisTools(checks),
  };
}

function loadAutomationStaticAnalysisConfig(rootDir, configPath) {
  const file = automationConfigPaths(configPath)
    .map((candidate) => path.resolve(rootDir, candidate))
    .find((candidate) => fs.existsSync(candidate));
  return parseAutomationConfig(
    file && parseJson(fs.readFileSync(file), path.relative(rootDir, file)),
  );
}

export function readLimitSources(rootDir, opts, snapshot) {
  const read = (file, format) => readBaseAndHead(rootDir, file, snapshot, format, writeError);
  const ratchetConfig = opts.ratchetConfig || DEFAULT_RATCHET_CONFIG;
  const ratchets = read(ratchetConfig, RATCHETS_FORMAT);
  rejectRatchetModes(ratchets.head ?? {}, ratchetConfig);
  const automation = automationConfigPaths(opts.configPath).map((file) =>
    read(file, { parse: parseAutomationConfig }),
  );
  const sourcesOf = (side) => ({
    ratchets: ratchets[side] ?? {},
    automation: automation.map((config) => config[side]).find(Boolean) ?? {
      tools: {},
    },
  });
  return {
    base: sourcesOf("base"),
    head: sourcesOf("head"),
    hasChanged: [ratchets, ...automation].some(({ base, head }) => base !== head),
  };
}

function parseDetectResults(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function normalizeExplicitMode(raw) {
  const trimmed = String(raw || "").trim();
  return trimmed === "enforcing" || trimmed === "advisory" ? trimmed : undefined;
}

export function parseExplicitOptionsKeys(env) {
  const raw = (env?.OPTIONS_JSON ?? "").trim();
  if (raw === "" || raw === "{}") return new Set();
  const parsed = parseOptionsObject(raw, "options-json");
  const keys = new Set();
  for (const [key, value] of Object.entries(parsed)) {
    if (value !== undefined && value !== null) keys.add(key);
  }
  return keys;
}

export function readExclusions(tool, env) {
  const raw = (env[`STATIC_ANALYSIS_EXCLUDE_${envKeyForTool(tool)}`] ?? "").trim();
  return raw === "" ? [] : requireStaticAnalysisExclusions(JSON.parse(raw), `${tool}-exclude`);
}

export const isSwitchedOff = ({ enabled = true } = {}) => !enabled;

export const isForcedOn = (tool, env, explicitKeys) =>
  explicitKeys.has(`${tool}-enabled`) &&
  env[`STATIC_ANALYSIS_ENABLED_${envKeyForTool(tool)}`] === "true";

export function resolveActiveStaticAnalysisTools(requestedTools, opts = {}) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const env = opts.env || process.env;
  const automationCfg = loadAutomationStaticAnalysisConfig(rootDir, opts.configPath);
  const detectResults = parseDetectResults(opts.detectResults);
  const explicitKeys = parseExplicitOptionsKeys(env);
  return requestedTools.filter((tool) => {
    const envEnabled = env[`STATIC_ANALYSIS_ENABLED_${envKeyForTool(tool)}`];
    if (envEnabled === "false") {
      return false;
    }
    if (String(detectResults[tool]) === "false") return false;
    if (isForcedOn(tool, env, explicitKeys)) return true;
    if (isSwitchedOff(automationCfg.tools[tool])) {
      return false;
    }
    return true;
  });
}
