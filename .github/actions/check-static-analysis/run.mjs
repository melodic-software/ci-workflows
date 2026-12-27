#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/checks";
import {
  FILE_SCOPED_STATIC_ANALYSIS_TOOLS,
  requireStaticAnalysisExclusions,
} from "#automation-core/config";

import { mergeActionOptions, parseOptionsObject } from "../../scripts/merge-action-options.mts";
import { checkAstGrep } from "./tools/ast-grep.mjs";
import {
  getToolConcurrencyPolicy,
  hasAnyConcurrentPair,
  resolveStaticAnalysisConcurrency,
  runBoundedToolBatch,
} from "./tools/batch-scheduler.mjs";
import { checkBiome } from "./tools/biome.mjs";
import {
  createRepoSnapshot,
  hydrateRepoSnapshot,
  resolveDiffBaseRef,
  resolveGitBaseRef,
  serializeRepoSnapshot,
} from "./tools/git-snapshots.mjs";
import { checkGolangci } from "./tools/golangci.mjs";
import { checkHadolint } from "./tools/hadolint.mjs";
import { checkKnip } from "./tools/knip.mjs";
import { checkOsvScanner } from "./tools/osv.mjs";
import { isPinnedVersion } from "./tools/pinned-tool.mjs";
import { checkRuff } from "./tools/ruff.mjs";
import { writeError, writeLog } from "./tools/step-log.mjs";
import {
  normalizeModeValue,
  parseJson,
  RATCHETS_FORMAT,
  readBaseAndHead,
  rejectRatchetModes,
  strictestLimits,
} from "./tools/strictest-limits.mjs";
import { checkTombi } from "./tools/tombi.mjs";
import { TOOL_PINS } from "./tools/tool-pins.mjs";
import { runToolInWorker, withDeferredWorkerSignals } from "./tools/tool-worker-client.mjs";
import { checkTy } from "./tools/ty.mjs";
import { checkYamllint } from "./tools/yamllint.mjs";

export { resolveDiffBaseRef, resolveGitBaseRef, resolveStaticAnalysisConcurrency };

const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_WORKER_PATH = fileURLToPath(new URL("./tools/tool-worker.mjs", import.meta.url));
const TOOL_RUNNERS = new Map([
  ["osv-scanner", checkOsvScanner],
  ["biome", checkBiome],
  ["ruff", checkRuff],
  ["knip", checkKnip],
  ["ast-grep", checkAstGrep],
  ["golangci", checkGolangci],
  ["ty", checkTy],
  ["hadolint", checkHadolint],
  ["yamllint", checkYamllint],
  ["tombi", checkTombi],
]);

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

function readLimitSources(rootDir, opts, snapshot) {
  const read = (file, format) => readBaseAndHead(rootDir, file, snapshot, format, writeError);
  const ratchetConfig = opts.ratchetConfig || ".github/static-analysis-ratchets.json";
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

function normalizeExplicitMode(raw) {
  const trimmed = String(raw || "").trim();
  return trimmed === "enforcing" || trimmed === "advisory" ? trimmed : undefined;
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
  const raw = (env[`STATIC_ANALYSIS_EXCLUDE_${envKeyForTool(tool)}`] ?? "").trim();
  return raw === "" ? [] : requireStaticAnalysisExclusions(JSON.parse(raw), `${tool}-exclude`);
}

const isSwitchedOff = ({ enabled = true } = {}) => !enabled;

const isForcedOn = (tool, env, explicitKeys) =>
  explicitKeys.has(`${tool}-enabled`) &&
  env[`STATIC_ANALYSIS_ENABLED_${envKeyForTool(tool)}`] === "true";

function executeBatchTool(tool, shared) {
  const runner = TOOL_RUNNERS.get(tool);
  if (!runner) throw new Error(`unsupported tool "${tool}"`);
  const autoToolCfg = shared.limitSources.head.automation.tools[tool] ?? {};
  const explicitOptionMode = shared.explicitKeys.has(`${tool}-mode`)
    ? normalizeModeValue(shared.env[`STATIC_ANALYSIS_MODE_${envKeyForTool(tool)}`])
    : undefined;
  const limitsFrom = ({ automation, ratchets }) => ({
    maxFindings: ratchets[tool]?.maxFindings,
    mode:
      normalizeExplicitMode(shared.opts.modesByTool?.[tool]) ??
      explicitOptionMode ??
      automation.tools[tool]?.mode ??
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
    shared.explicitKeys.has("biome-include-plugins") || shared.explicitKeys.has("include-plugins");
  const includePlugins =
    tool === "biome" && !explicitIncludePlugins && typeof autoToolCfg.includePlugins === "boolean"
      ? shared.includePlugins && autoToolCfg.includePlugins
      : shared.includePlugins;
  try {
    const exclusions = readExclusions(tool, shared.env);
    const exclusionsWith = ({ automation }) => [
      ...exclusions,
      ...(automation.tools[tool]?.exclude ?? []).filter(
        (entry) =>
          typeof entry?.glob === "string" &&
          !exclusions.some(({ glob, rule }) => glob === entry.glob && rule === entry.rule),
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

function prepareBatchContext(opts) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const env = opts.env || process.env;
  const enabledTools = resolveActiveStaticAnalysisTools(opts.tools, {
    rootDir,
    configPath: opts.configPath,
    detectResults: opts.detectResults,
    env,
  });
  const repository =
    enabledTools.length > 0 ? createRepoSnapshot(rootDir, opts.baseRef || "") : null;
  const limitSources = repository && readLimitSources(rootDir, opts, repository);
  const snapshot = repository && { ...repository, hasChangedSettings: limitSources.hasChanged };
  const standardsDir = (opts.standardsDir || "").trim();
  const includePlugins = typeof opts.includePlugins !== "boolean" || opts.includePlugins;
  const explicitKeys = parseExplicitOptionsKeys(env);
  return {
    enabledTools,
    shared: {
      opts,
      rootDir,
      env,
      limitSources,
      snapshot,
      standardsDir,
      includePlugins,
      explicitKeys,
    },
  };
}

function serializeSharedContext(shared) {
  return {
    opts: {
      mode: shared.opts.mode,
      modesByTool: shared.opts.modesByTool,
      isolateErrors: shared.opts.isolateErrors,
    },
    rootDir: shared.rootDir,
    env: { ...shared.env },
    limitSources: shared.limitSources,
    snapshot: serializeRepoSnapshot(shared.snapshot),
    standardsDir: shared.standardsDir,
    includePlugins: shared.includePlugins,
    explicitKeys: [...shared.explicitKeys],
  };
}

export function executeBatchToolFromSerialized({ tool, shared }) {
  return executeBatchTool(tool, {
    ...shared,
    snapshot: hydrateRepoSnapshot(shared.rootDir, shared.snapshot),
    explicitKeys: new Set(shared.explicitKeys),
  });
}

function runSerially({ enabledTools, shared }) {
  const resultsByTool = {};
  let allOk = true;
  for (const tool of enabledTools) {
    const result = executeBatchTool(tool, shared);
    resultsByTool[tool] = result;
    if (!result.ok) allOk = false;
  }
  return {
    ok: allOk,
    orderedTools: [...enabledTools],
    resultsByTool,
    snapshot: shared.snapshot,
  };
}

export function runStaticAnalysisBatch(opts) {
  return runSerially(prepareBatchContext(opts));
}

export async function runStaticAnalysisBatchConcurrent(opts) {
  const context = prepareBatchContext(opts);
  const { enabledTools, shared } = context;
  const concurrency = opts.concurrency ?? resolveStaticAnalysisConcurrency(shared.env);
  const policyOptions = {
    rootDir: shared.rootDir,
    standardsDir: shared.standardsDir,
    actionDir: ACTION_DIR,
  };
  const policyForTool = (tool) => getToolConcurrencyPolicy(tool, shared.snapshot, policyOptions);
  if (
    enabledTools.length <= 1 ||
    concurrency === 1 ||
    !hasAnyConcurrentPair(enabledTools, policyForTool)
  ) {
    return runSerially(context);
  }

  const serializedShared = serializeSharedContext(shared);
  const bufferedLogs = new Map();
  const batch = await withDeferredWorkerSignals((shouldAbort) =>
    runBoundedToolBatch({
      tools: enabledTools,
      concurrency,
      getPolicy: policyForTool,
      isolateErrors: Boolean(opts.isolateErrors),
      shouldAbort,
      onErrorResult: (tool, error) =>
        buildExecutionErrorResult(tool, opts.modesByTool?.[tool] || opts.mode || "auto", error),
      runTool: async (tool) => {
        const { result, stdout, stderr } = await runToolInWorker(TOOL_WORKER_PATH, {
          tool,
          shared: serializedShared,
        });
        bufferedLogs.set(tool, { stdout, stderr });
        return result;
      },
    }),
  );

  for (const tool of batch.orderedTools) {
    const logs = bufferedLogs.get(tool);
    if (logs?.stdout) process.stdout.write(logs.stdout);
    if (logs?.stderr) process.stderr.write(logs.stderr);
  }
  return {
    ...batch,
    snapshot: shared.snapshot,
  };
}

export function runStaticAnalysisCheck(opts) {
  return runStaticAnalysisBatch({
    ...opts,
    tools: [opts.tool],
    isolateErrors: false,
  }).resultsByTool[opts.tool];
}

const envKeyForTool = (tool) => tool.toUpperCase().replaceAll("-", "_");

function toolOutcome(result) {
  if (!result || result.skipped) return "skipped";
  if (result.errorMessage) return "not-judged";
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
    writeError(
      `[notice] ${tool}: ${limit}. A change is held to the stricter limit of its base branch, ${baseRef}.${advice}`,
    );
  }
}

function writeExclusions(tool, exclusions) {
  for (const { glob, rule, reason, fileCount } of exclusions) {
    const subject = rule === undefined ? "" : `${JSON.stringify(rule)} in `;
    writeLog(
      `${tool}: left out ${subject}${String(fileCount)} file(s) that match ${JSON.stringify(glob)}, because ${JSON.stringify(reason)}`,
    );
  }
}

function writeToolBatchSummary(tool, result) {
  if (process.env.GITHUB_STEP_SUMMARY && result.summaryMarkdown) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.summaryMarkdown}\n`, "utf8");
  }
  if (result.errorMessage) {
    writeError(`[error] ${tool}: ${result.errorMessage}`);
  }
  for (const item of result.blockingFindings) {
    const loc = item.line ? `:${String(item.line)}` : "";
    writeError(`[error] ${item.file}${loc}: [${item.code}] ${item.message}`);
  }
  for (const line of result.remedy) {
    writeError(`${tool}: ${line}`);
  }
  for (const item of result.advisoryFindings.slice(0, MAX_ADVISORY_LINES)) {
    const loc = item.line ? `:${String(item.line)}` : "";
    writeLog(`[advisory] ${item.file}${loc}: [${item.code}] ${item.message}`);
  }
  const hiddenAdvisories = result.advisoryFindings.length - MAX_ADVISORY_LINES;
  if (hiddenAdvisories > 0) {
    writeLog(`${tool}: ${String(hiddenAdvisories)} more advisory finding(s) not shown`);
  }
  if (result.scanScope) {
    writeLog(`${tool}: ${result.scanScope}.`);
  }
  const skipped = result.skipped ? "skipped: " : "";
  writeLog(`${tool} (${result.mode}): ${skipped}${result.report.summary}.`);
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

function runOrExit(run) {
  try {
    return run();
  } catch (error) {
    for (const line of [`[error] ${error.message}`, ...COULD_NOT_COMPARE]) {
      writeError(`check-static-analysis: ${line}`);
    }
    return process.exit(1);
  }
}

async function runOrExitAsync(run) {
  try {
    return await run();
  } catch (error) {
    for (const line of [`[error] ${error.message}`, ...COULD_NOT_COMPARE]) {
      writeError(`check-static-analysis: ${line}`);
    }
    return process.exit(1);
  }
}

const TOOL_LISTS = {
  "--resolve-active": () => true,
  "--resolve-unpinned": (tool) => !isPinnedVersion(TOOL_PINS[tool], process.env),
};

async function main() {
  const env = resolveStaticAnalysisEnv(process.env);
  const argv = process.argv.slice(2);
  const listFlag = argv.find((arg) => Object.hasOwn(TOOL_LISTS, arg));
  const parseArgv = argv.filter((arg) => arg !== listFlag);
  let requestedTools;
  try {
    requestedTools = parseRequestedTools(parseArgv, env);
  } catch (error) {
    if (listFlag) {
      process.stdout.write("\n");
      return;
    }
    writeError(`check-static-analysis: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  const activeTools = runOrExit(() =>
    resolveActiveStaticAnalysisTools(requestedTools, {
      rootDir: env.ROOT_DIR || process.cwd(),
      configPath: env.CONFIG_PATH || "",
      detectResults: env.DETECT_RESULTS || "",
      env,
    }),
  );
  if (listFlag) {
    process.stdout.write(`${activeTools.filter(TOOL_LISTS[listFlag]).join(",")}\n`);
    return;
  }
  const defaultMode = normalizeExplicitMode(env.STATIC_ANALYSIS_MODE);
  const modesByTool = {};
  for (const tool of activeTools) {
    const explicit = normalizeExplicitMode(env[`STATIC_ANALYSIS_MODE_${envKeyForTool(tool)}`]);
    if (explicit) modesByTool[tool] = explicit;
  }

  const batch = await runOrExitAsync(() =>
    runStaticAnalysisBatchConcurrent({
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
      ratchetConfig: env.RATCHET_CONFIG,
      isolateErrors: true,
    }),
  );

  writeGitHubOutputs(batch);
  writeBatchSummaries(batch);
  if (!batch.ok) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
