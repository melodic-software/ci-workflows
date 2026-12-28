#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseRequestedTools, resolveStaticAnalysisEnv } from "./tools/batch-options.mjs";
import { writeBatchSummaries, writeGitHubOutputs } from "./tools/batch-report.mjs";
import { runStaticAnalysisBatchConcurrent } from "./tools/batch-runner.mjs";
import {
  envKeyForTool,
  normalizeExplicitMode,
  resolveActiveStaticAnalysisTools,
} from "./tools/batch-settings.mjs";
import { isPinnedVersion } from "./tools/pinned-tool.mjs";
import { writeError } from "./tools/step-log.mjs";
import { COULD_NOT_COMPARE } from "./tools/tool-execution.mjs";
import { TOOL_PINS } from "./tools/tool-pins.mjs";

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

const TOOL_LISTS = {
  "--resolve-active": () => true,
  "--resolve-unpinned": (tool) =>
    Object.hasOwn(TOOL_PINS, tool) && !isPinnedVersion(TOOL_PINS[tool], process.env),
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

  const activeTools = await runOrExit(() =>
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
