#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STATIC_ANALYSIS_TOOL_REGISTRY } from "#automation-core/types";

import { parseRequestedTools, resolveStaticAnalysisEnv } from "./tools/batch-options.mjs";
import { writeBatchSummaries, writeGitHubOutputs } from "./tools/batch-report.mjs";
import { runStaticAnalysisBatchConcurrent } from "./tools/batch-runner.mjs";
import {
  envKeyForTool,
  normalizeExplicitMode,
  resolveActiveStaticAnalysisTools,
} from "./tools/batch-settings.mjs";
import { listRepoFiles } from "./tools/git-files.mjs";
import { normalizeBaseBranchName } from "./tools/git-refs.mjs";
import { isOnPath, isPinnedVersion } from "./tools/pinned-tool.mjs";
import { writeError } from "./tools/step-log.mjs";
import { TOOL_PINS } from "./tools/tool-adapters.mjs";
import { COULD_NOT_COMPARE } from "./tools/tool-execution.mjs";

export {
  runStaticAnalysisBatch,
  runStaticAnalysisCheck,
} from "./tools/batch-runner.mjs";
export { resolveStaticAnalysisConcurrency } from "./tools/batch-scheduler.mjs";
export { resolveDiffBaseRef, resolveGitBaseRef } from "./tools/git-snapshots.mjs";
export {
  parseRequestedTools,
  resolveActiveStaticAnalysisTools,
  resolveStaticAnalysisEnv,
  runStaticAnalysisBatchConcurrent,
};

async function runOrExit(run) {
  try {
    return await run();
  } catch (error) {
    for (const line of [`[error] ${error.message}`, ...COULD_NOT_COMPARE]) {
      writeError(`check-static-analysis: ${line}`);
    }
    return process.exit(1);
  }
}

const PROBE_FLAG = "--resolve-probe";
const isUnpinned = (tool) =>
  Object.hasOwn(TOOL_PINS, tool) && !isPinnedVersion(TOOL_PINS[tool], process.env);
const toolList = (tools) => tools.join(",");
const unpinnedList = (tools) => toolList(tools.filter(isUnpinned));

function needsUv(tools, unpinned) {
  const patterns = tools
    .map((tool) => ({ tool, ...STATIC_ANALYSIS_TOOL_REGISTRY[tool] }))
    .filter(({ tool, needsUv: need }) =>
      unpinned.includes(tool)
        ? need !== undefined
        : need === "always" && !isOnPath("uv", process.env),
    )
    .map(({ files }) => files);
  return (
    patterns.length > 0 &&
    listRepoFiles(".").some((file) => patterns.some((pattern) => pattern.test(file)))
  );
}

const TOOL_LISTS = {
  "--resolve-active": toolList,
  "--resolve-unpinned": unpinnedList,
  [PROBE_FLAG]: (tools, env) => {
    const unpinned = tools.filter(isUnpinned);
    return [
      toolList(tools),
      toolList(unpinned),
      `needs-standards=${tools.some((tool) => STATIC_ANALYSIS_TOOL_REGISTRY[tool].readsStandards === true)}`,
      `needs-uv=${needsUv(tools, unpinned)}`,
      `base-ref=${normalizeBaseBranchName(env.BASE_REF)}`,
    ].join("\n");
  },
};

function resolveProbeEnv(env) {
  const hasOptions = env.OPTIONS_JSON && env.OPTIONS_JSON !== "{}";
  try {
    const merged = resolveStaticAnalysisEnv(env);
    if (!hasOptions) merged.BASE_REF = env.BASE_REF;
    if (/[\r\n]/u.test(merged.BASE_REF) || merged.BASE_REF?.includes("\0")) {
      throw new Error("base-ref must be a single line without NUL bytes");
    }
    return merged;
  } catch (error) {
    if (!hasOptions) throw error;
    writeError(`::error::merge-action-options: ${error.message}`);
    process.exit(2);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const listFlag = argv.find((arg) => Object.hasOwn(TOOL_LISTS, arg));
  const env = listFlag === PROBE_FLAG ? resolveProbeEnv(process.env) : resolveStaticAnalysisEnv();
  const writeList = (tools) => process.stdout.write(`${TOOL_LISTS[listFlag](tools, env)}\n`);
  const parseArgv = argv.filter((arg) => arg !== listFlag);
  let requestedTools;
  try {
    requestedTools = parseRequestedTools(parseArgv, env);
  } catch (error) {
    if (listFlag) {
      writeList([]);
      return;
    }
    writeError(`check-static-analysis: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  const activeTools = await runOrExit(() =>
    resolveActiveStaticAnalysisTools(requestedTools, {
      rootDir: env.ROOT_DIR || process.cwd(),
      configPath: env.CONFIG_PATH || "",
      detectResults: env.DETECT_RESULTS || "",
      env,
    }),
  );
  if (listFlag) {
    writeList(activeTools);
    return;
  }
  const defaultMode = normalizeExplicitMode(env.STATIC_ANALYSIS_MODE);
  const modesByTool = {};
  for (const tool of activeTools) {
    const explicit = normalizeExplicitMode(env[`STATIC_ANALYSIS_MODE_${envKeyForTool(tool)}`]);
    if (explicit) modesByTool[tool] = explicit;
  }

  const batch = await runOrExit(() =>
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
