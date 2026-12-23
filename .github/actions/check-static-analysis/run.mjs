#!/usr/bin/env node
/**
 * Fleet-safe static-analysis ratchet orchestrator for `run-checks.yml`.
 * Supports single-tool (`--tool` / `STATIC_ANALYSIS_TOOL`) and single-pass batched
 * (`--tools=osv-scanner,biome,ruff,knip,vulture,ast-grep,golangci` / `STATIC_ANALYSIS_TOOLS`)
 * execution sharing one `git ls-files`, one `git diff`, and one base-ref resolution.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/checks";
import {
  FILE_SCOPED_STATIC_ANALYSIS_TOOLS,
  requireStaticAnalysisExclusions,
} from "#automation-core/config";
import {
  mergeActionOptions,
  parseOptionsObject,
} from "../../scripts/merge-action-options.mts";

import { checkAstGrep } from "./tools/ast-grep.mjs";
import { checkBiome } from "./tools/biome.mjs";
import {
  createRepoSnapshot,
  resolveDiffBaseRef,
  resolveGitBaseRef,
} from "./tools/git-snapshots.mjs";
import { checkGolangci } from "./tools/golangci.mjs";
import { checkHadolint } from "./tools/hadolint.mjs";
import { checkKnip } from "./tools/knip.mjs";
import { checkOsvScanner } from "./tools/osv.mjs";
import { checkRuff } from "./tools/ruff.mjs";
import {
  normalizeModeValue,
  parseRatchets,
  readBaseAndHead,
  strictestLimits,
} from "./tools/strictest-limits.mjs";
import { checkTombi } from "./tools/tombi.mjs";
import { checkTy } from "./tools/ty.mjs";
import { checkVulture } from "./tools/vulture.mjs";
import { checkYamllint } from "./tools/yamllint.mjs";

export { resolveDiffBaseRef, resolveGitBaseRef };

const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_RUNNERS = new Map([
  ["osv-scanner", checkOsvScanner],
  ["biome", checkBiome],
  ["ruff", checkRuff],
  ["knip", checkKnip],
  ["vulture", checkVulture],
  ["ast-grep", checkAstGrep],
  ["golangci", checkGolangci],
  ["ty", checkTy],
  ["hadolint", checkHadolint],
  ["yamllint", checkYamllint],
  ["tombi", checkTombi],
]);

/** @param {Record<string, any>} checks */
function extractAutomationToolsMap(checks) {
  /** @type {Record<string, { readonly enabled?: boolean; readonly mode?: "auto" | "enforcing" | "advisory"; readonly includePlugins?: boolean }>} */
  const tools = {};
  if (
    checks.tools &&
    typeof checks.tools === "object" &&
    !Array.isArray(checks.tools)
  ) {
    for (const [tool, flag] of Object.entries(checks.tools)) {
      if (typeof flag === "boolean") tools[tool] = { enabled: flag };
    }
  }
  const saTools = checks.staticAnalysis?.tools;
  if (!saTools || typeof saTools !== "object") return tools;
  for (const [tool, entry] of Object.entries(saTools)) {
    if (!entry || typeof entry !== "object") continue;
    const mode = normalizeModeValue(entry.mode);
    tools[tool] = {
      ...(tools[tool] ?? {}),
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
  return configPath
    ? [configPath]
    : ["automation.json", ".github/automation.json"];
}

function parseAutomationConfig(document) {
  const checks = document?.checks;
  if (!checks || typeof checks !== "object") return { tools: {} };
  return {
    mode: normalizeModeValue(checks.staticAnalysis?.mode),
    tools: extractAutomationToolsMap(checks),
  };
}

/** @param {string} rootDir @param {string | undefined} configPath */
function loadAutomationStaticAnalysisConfig(rootDir, configPath) {
  const file = automationConfigPaths(configPath)
    .map((candidate) => path.resolve(rootDir, candidate))
    .find((candidate) => fs.existsSync(candidate));
  return parseAutomationConfig(
    file && JSON.parse(fs.readFileSync(file, "utf8")),
  );
}

function readLimitSources(rootDir, opts, snapshot) {
  const read = (file, parse) =>
    readBaseAndHead(rootDir, file, snapshot, parse, (line) =>
      process.stderr.write(`${line}\n`),
    );
  const ratchets = read(
    opts.ratchetConfig || ".github/static-analysis-ratchets.json",
    parseRatchets,
  );
  const automation = automationConfigPaths(opts.configPath).map((file) =>
    read(file, parseAutomationConfig),
  );
  const sourcesOf = (side) => ({
    ratchets: ratchets[side] ?? {},
    automation: automation.map((config) => config[side]).find(Boolean) ?? {
      tools: {},
    },
  });
  return { base: sourcesOf("base"), head: sourcesOf("head") };
}

/** @param {string | Readonly<Record<string, unknown>> | undefined} raw */
function parseDetectResults(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

/** @param {string | undefined} raw @returns {"enforcing" | "advisory" | undefined} */
function normalizeExplicitMode(raw) {
  const trimmed = String(raw || "").trim();
  return trimmed === "enforcing" || trimmed === "advisory"
    ? trimmed
    : undefined;
}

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

/**
 * Parse requested tools from CLI flags (`--tools=...` / `--tool=...`) or env vars.
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function parseRequestedTools(argv, env = process.env) {
  const raw = readRawToolsArgument(argv, env);
  const seen = new Set();
  /** @type {string[]} */
  const tools = [];
  for (const part of raw.split(",")) {
    const tool = part.trim();
    if (!tool) continue;
    if (!STATIC_ANALYSIS_TOOLS.includes(/** @type {any} */ (tool))) {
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

const COULD_NOT_COMPARE = Object.freeze([
  "Blocked: the check could not finish, so nothing was compared.",
  "Fix: correct the cause named in the error above. If it is a failed download or a missing binary, re-run the job.",
  "Not a fix: disabling the tool, or advisory mode, which fails on this error too.",
]);

function buildExecutionErrorResult(tool, mode, error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    tool,
    ok: false,
    mode,
    skipped: false,
    blockingFindings: [],
    advisoryFindings: [],
    remedy: COULD_NOT_COMPARE,
    report: { summary: `execution error: ${message}` },
    summaryMarkdown: `### ${tool} (${mode})\n\n- **Status:** fail\n- **Error:** ${message}\n\n${COULD_NOT_COMPARE.join("\n")}\n`,
    errorMessage: message,
  };
}

function parseExplicitOptionsKeys(env) {
  const raw = (env?.OPTIONS_JSON ?? "").trim();
  if (raw === "" || raw === "{}") return new Set();
  const parsed = parseOptionsObject(raw, "options-json");
  const keys = new Set();
  for (const [key, value] of Object.entries(parsed)) {
    if (value !== undefined && value !== null) keys.add(key);
  }
  return keys;
}

function readExclusions(tool, env) {
  const raw = (
    env[`STATIC_ANALYSIS_EXCLUDE_${envKeyForTool(tool)}`] ?? ""
  ).trim();
  return raw === ""
    ? []
    : requireStaticAnalysisExclusions(JSON.parse(raw), `${tool}-exclude`);
}

const isSwitchedOff = ({ enabled = true } = {}) => !enabled;

const isForcedOn = (tool, env, explicitKeys) =>
  explicitKeys.has(`${tool}-enabled`) &&
  env[`STATIC_ANALYSIS_ENABLED_${envKeyForTool(tool)}`] === "true";

function executeBatchTool(tool, shared) {
  const runner = TOOL_RUNNERS.get(tool);
  if (!runner) throw new Error(`unsupported tool "${tool}"`);
  const autoToolCfg = shared.automationCfg.tools[tool] ?? {};
  const explicitOptionMode = shared.explicitKeys.has(`${tool}-mode`)
    ? normalizeModeValue(
        shared.env[`STATIC_ANALYSIS_MODE_${envKeyForTool(tool)}`],
      )
    : undefined;
  const limitsFrom = ({ automation, ratchets }) => ({
    maxFindings: ratchets[tool]?.maxFindings,
    mode:
      normalizeExplicitMode(shared.opts.modesByTool?.[tool]) ??
      explicitOptionMode ??
      automation.tools[tool]?.mode ??
      ratchets[tool]?.mode ??
      normalizeExplicitMode(shared.opts.mode) ??
      automation.mode ??
      "auto",
  });
  const limitsOnBase = limitsFrom(shared.limitSources.base);
  const { mode, maxFindings, keptFromBase } = strictestLimits(
    limitsOnBase,
    limitsFrom(shared.limitSources.head),
  );
  const explicitIncludePlugins =
    shared.explicitKeys.has("biome-include-plugins") ||
    shared.explicitKeys.has("include-plugins");
  const includePlugins =
    tool === "biome" &&
    !explicitIncludePlugins &&
    typeof autoToolCfg.includePlugins === "boolean"
      ? shared.includePlugins && autoToolCfg.includePlugins
      : shared.includePlugins;
  try {
    const exclusions = readExclusions(tool, shared.env);
    const exclusionsWith = ({ automation }) => [
      ...exclusions,
      ...(automation.tools[tool]?.exclude ?? []).filter(
        (entry) =>
          typeof entry?.glob === "string" &&
          !exclusions.some(
            ({ glob, rule }) => glob === entry.glob && rule === entry.rule,
          ),
      ),
    ];
    const result = runner({
      rootDir: shared.rootDir,
      env: shared.env,
      mode,
      maxFindings,
      limitsOnBase,
      isOffOnBase:
        !isForcedOn(tool, shared.env, shared.explicitKeys) &&
        isSwitchedOff(shared.limitSources.base.automation.tools[tool]),
      snapshot: { ...shared.snapshot, exclusions },
      exclusionsOf: {
        base: exclusionsWith(shared.limitSources.base),
        head: exclusionsWith(shared.limitSources.head),
      },
      standardsDir: shared.standardsDir,
      includePlugins,
      actionDir: ACTION_DIR,
    });
    return result.skipped ? result : { ...result, keptFromBase };
  } catch (error) {
    if (!shared.opts.isolateErrors) throw error;
    return buildExecutionErrorResult(tool, mode, error);
  }
}

/**
 * Resolve the effective enabled static-analysis tools after applying env flags,
 * `detectResults`, and `automation.json` (`checks.staticAnalysis` / `checks.tools`).
 * @param {readonly string[]} requestedTools
 * @param {{ rootDir?: string; configPath?: string; detectResults?: string | Readonly<Record<string, unknown>>; env?: NodeJS.ProcessEnv }} [opts]
 * @returns {string[]}
 */
export function resolveActiveStaticAnalysisTools(requestedTools, opts = {}) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const env = opts.env || process.env;
  const automationCfg = loadAutomationStaticAnalysisConfig(
    rootDir,
    opts.configPath,
  );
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

/**
 * Run one or more static-analysis tools in a single pass sharing one git snapshot.
 * @param {Record<string, any>} opts
 */
export function runStaticAnalysisBatch(opts) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const env = opts.env || process.env;
  const automationCfg = loadAutomationStaticAnalysisConfig(
    rootDir,
    opts.configPath,
  );
  const enabledTools = resolveActiveStaticAnalysisTools(opts.tools, {
    rootDir,
    configPath: opts.configPath,
    detectResults: opts.detectResults,
    env,
  });
  const snapshot =
    enabledTools.length > 0
      ? createRepoSnapshot(rootDir, opts.baseRef || "")
      : null;
  const limitSources = snapshot && readLimitSources(rootDir, opts, snapshot);
  const standardsDir = (opts.standardsDir || "").trim();
  const includePlugins =
    typeof opts.includePlugins !== "boolean" || opts.includePlugins;
  const explicitKeys = parseExplicitOptionsKeys(env);

  /** @type {Record<string, any>} */
  const resultsByTool = {};
  let allOk = true;
  for (const tool of enabledTools) {
    const result = executeBatchTool(tool, {
      opts,
      rootDir,
      env,
      limitSources,
      automationCfg,
      snapshot,
      standardsDir,
      includePlugins,
      explicitKeys,
    });
    resultsByTool[tool] = result;
    if (!result.ok) allOk = false;
  }
  return {
    ok: allOk,
    orderedTools: [...enabledTools],
    resultsByTool,
    snapshot,
  };
}

/**
 * Run a single static-analysis tool check with shrinking-ratchet evaluation against `rootDir`.
 * @param {Record<string, any>} opts
 */
export function runStaticAnalysisCheck(opts) {
  return runStaticAnalysisBatch({
    ...opts,
    tools: [opts.tool],
    isolateErrors: false,
  }).resultsByTool[opts.tool];
}

/** @param {string} tool */
const envKeyForTool = (tool) => tool.toUpperCase().replaceAll("-", "_");

function toolOutcome(result) {
  if (!result || result.skipped) return "skipped";
  return result.ok ? "success" : "failure";
}

function writeGitHubOutputs(batch) {
  if (!process.env.GITHUB_OUTPUT) return;
  const lines = STATIC_ANALYSIS_TOOLS.map(
    (tool) => `${tool}-outcome=${toolOutcome(batch.resultsByTool[tool])}`,
  );
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8");
}

const MAX_ADVISORY_LINES = 25;

function writeKeptLimits(tool, { ok, keptFromBase = [] }, baseRef) {
  const advice = ok
    ? ""
    : ` If this change does not loosen it, ${baseRef} was tightened later: update this branch from ${baseRef}.`;
  for (const limit of keptFromBase) {
    process.stderr.write(
      `[notice] ${tool}: ${limit}. A change is held to the stricter limit of its base branch, ${baseRef}.${advice}\n`,
    );
  }
}

function writeExclusions(tool, exclusions) {
  for (const { glob, rule, reason, fileCount } of exclusions) {
    const subject = rule === undefined ? "" : `${JSON.stringify(rule)} in `;
    process.stdout.write(
      `${tool}: left out ${subject}${String(fileCount)} file(s) that match ${JSON.stringify(glob)}, because ${JSON.stringify(reason)}\n`,
    );
  }
}

function writeToolBatchSummary(tool, result) {
  if (process.env.GITHUB_STEP_SUMMARY && result.summaryMarkdown) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `${result.summaryMarkdown}\n`,
      "utf8",
    );
  }
  if (result.errorMessage) {
    process.stderr.write(`[error] ${tool}: ${result.errorMessage}\n`);
  }
  for (const item of result.blockingFindings) {
    const loc = item.line ? `:${String(item.line)}` : "";
    process.stderr.write(
      `[error] ${item.file}${loc}: [${item.code}] ${item.message}\n`,
    );
  }
  for (const line of result.remedy) {
    process.stderr.write(`${tool}: ${line}\n`);
  }
  for (const item of result.advisoryFindings.slice(0, MAX_ADVISORY_LINES)) {
    const loc = item.line ? `:${String(item.line)}` : "";
    process.stdout.write(
      `[advisory] ${item.file}${loc}: [${item.code}] ${item.message}\n`,
    );
  }
  const hiddenAdvisories = result.advisoryFindings.length - MAX_ADVISORY_LINES;
  if (hiddenAdvisories > 0) {
    process.stdout.write(
      `${tool}: ${String(hiddenAdvisories)} more advisory finding(s) not shown\n`,
    );
  }
  const skipped = result.skipped ? "skipped: " : "";
  process.stdout.write(
    `${tool} (${result.mode}): ${skipped}${result.report.summary}.\n`,
  );
}

function writeBatchSummaries(batch) {
  for (const tool of batch.orderedTools) {
    const result = batch.resultsByTool[tool];
    writeKeptLimits(tool, result, batch.snapshot.baseRef);
    writeExclusions(tool, result.exclusions ?? []);
    writeToolBatchSummary(tool, result);
  }
}

const STATIC_ANALYSIS_OPTION_SPECS = [
  { key: "tool", envVar: "STATIC_ANALYSIS_TOOL", defaultValue: "" },
  { key: "tools", envVar: "STATIC_ANALYSIS_TOOLS", defaultValue: "" },
  { key: "mode", envVar: "STATIC_ANALYSIS_MODE", defaultValue: "auto" },
  {
    key: "osv-scanner-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_OSV_SCANNER",
    defaultValue: "true",
  },
  {
    key: "osv-scanner-mode",
    envVar: "STATIC_ANALYSIS_MODE_OSV_SCANNER",
    defaultValue: "",
  },
  {
    key: "biome-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_BIOME",
    defaultValue: "true",
  },
  {
    key: "biome-mode",
    envVar: "STATIC_ANALYSIS_MODE_BIOME",
    defaultValue: "",
  },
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
  {
    key: "ruff-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_RUFF",
    defaultValue: "true",
  },
  { key: "ruff-mode", envVar: "STATIC_ANALYSIS_MODE_RUFF", defaultValue: "" },
  {
    key: "knip-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_KNIP",
    defaultValue: "true",
  },
  { key: "knip-mode", envVar: "STATIC_ANALYSIS_MODE_KNIP", defaultValue: "" },
  {
    key: "vulture-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_VULTURE",
    defaultValue: "true",
  },
  {
    key: "vulture-mode",
    envVar: "STATIC_ANALYSIS_MODE_VULTURE",
    defaultValue: "",
  },
  {
    key: "ast-grep-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_AST_GREP",
    defaultValue: "true",
  },
  {
    key: "ast-grep-mode",
    envVar: "STATIC_ANALYSIS_MODE_AST_GREP",
    defaultValue: "",
  },
  {
    key: "golangci-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_GOLANGCI",
    defaultValue: "true",
  },
  {
    key: "golangci-mode",
    envVar: "STATIC_ANALYSIS_MODE_GOLANGCI",
    defaultValue: "",
  },
  {
    key: "ty-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_TY",
    defaultValue: "true",
  },
  { key: "ty-mode", envVar: "STATIC_ANALYSIS_MODE_TY", defaultValue: "" },
  {
    key: "hadolint-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_HADOLINT",
    defaultValue: "true",
  },
  {
    key: "hadolint-mode",
    envVar: "STATIC_ANALYSIS_MODE_HADOLINT",
    defaultValue: "",
  },
  {
    key: "yamllint-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_YAMLLINT",
    defaultValue: "true",
  },
  {
    key: "yamllint-mode",
    envVar: "STATIC_ANALYSIS_MODE_YAMLLINT",
    defaultValue: "",
  },
  {
    key: "tombi-enabled",
    envVar: "STATIC_ANALYSIS_ENABLED_TOMBI",
    defaultValue: "true",
  },
  {
    key: "tombi-mode",
    envVar: "STATIC_ANALYSIS_MODE_TOMBI",
    defaultValue: "",
  },
  ...FILE_SCOPED_STATIC_ANALYSIS_TOOLS.map((tool) => ({
    key: `${tool}-exclude`,
    envVar: `STATIC_ANALYSIS_EXCLUDE_${envKeyForTool(tool)}`,
    defaultValue: "",
  })),
  {
    key: "ratchet-config",
    envVar: "RATCHET_CONFIG",
    defaultValue: ".github/static-analysis-ratchets.json",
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

function runBatchOrExit(opts) {
  try {
    return runStaticAnalysisBatch(opts);
  } catch (error) {
    const lines = [`[error] ${error.message}`, ...COULD_NOT_COMPARE];
    process.stderr.write(
      lines.map((line) => `check-static-analysis: ${line}\n`).join(""),
    );
    return process.exit(1);
  }
}

function main() {
  const env = resolveStaticAnalysisEnv(process.env);
  const argv = process.argv.slice(2);
  const resolveOnly = argv.includes("--resolve-active");
  const parseArgv = argv.filter((arg) => arg !== "--resolve-active");
  /** @type {string[]} */
  let requestedTools;
  try {
    requestedTools = parseRequestedTools(parseArgv, env);
  } catch (error) {
    if (resolveOnly) {
      process.stdout.write("\n");
      return;
    }
    process.stderr.write(
      `check-static-analysis: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  }

  const activeTools = resolveActiveStaticAnalysisTools(requestedTools, {
    rootDir: env.ROOT_DIR || process.cwd(),
    configPath: env.CONFIG_PATH || "",
    detectResults: env.DETECT_RESULTS || "",
    env,
  });
  if (resolveOnly) {
    process.stdout.write(`${activeTools.join(",")}\n`);
    return;
  }
  const defaultMode = normalizeExplicitMode(env.STATIC_ANALYSIS_MODE);
  /** @type {Record<string, "enforcing" | "advisory">} */
  const modesByTool = {};
  for (const tool of activeTools) {
    const explicit = normalizeExplicitMode(
      env[`STATIC_ANALYSIS_MODE_${envKeyForTool(tool)}`],
    );
    if (explicit) modesByTool[tool] = explicit;
  }

  const batch = runBatchOrExit({
    tools: activeTools,
    rootDir: env.ROOT_DIR || process.cwd(),
    env,
    ...(defaultMode ? { mode: defaultMode } : {}),
    modesByTool,
    configPath: env.CONFIG_PATH || "",
    detectResults: env.DETECT_RESULTS || "",
    baseRef: env.BASE_REF || "",
    standardsDir: env.STANDARDS_DIR || "",
    includePlugins: env.INCLUDE_PLUGINS !== "false",
    ratchetConfig:
      env.RATCHET_CONFIG || ".github/static-analysis-ratchets.json",
    isolateErrors: true,
  });

  writeGitHubOutputs(batch);
  writeBatchSummaries(batch);
  if (!batch.ok) process.exit(1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
