import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  getToolConcurrencyPolicy,
  hasAnyConcurrentPair,
  resolveStaticAnalysisConcurrency,
  runBoundedToolBatch,
} from "./batch-scheduler.mjs";
import {
  parseExplicitOptionsKeys,
  readLimitSources,
  resolveActiveStaticAnalysisTools,
} from "./batch-settings.mjs";
import { createRepoSnapshot } from "./git-snapshots.mjs";
import { readSkippedFolders } from "./skipped-folders.mjs";
import { removeAbandonedFolders } from "./temporary-folders.mjs";
import {
  ACTION_DIR,
  buildExecutionErrorResult,
  executeBatchTool,
  serializeSharedContext,
} from "./tool-execution.mjs";
import { runToolInWorker, withDeferredWorkerSignals } from "./tool-worker-client.mjs";

const TOOL_WORKER_PATH = fileURLToPath(new URL("./tool-worker.mjs", import.meta.url));

function prepareBatchContext(opts) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const env = opts.env || process.env;
  removeAbandonedFolders();
  const enabledTools = resolveActiveStaticAnalysisTools(opts.tools, {
    rootDir,
    configPath: opts.configPath,
    detectResults: opts.detectResults,
    env,
  });
  const standardsDir = (opts.standardsDir || "").trim();
  const repository =
    enabledTools.length > 0
      ? createRepoSnapshot(rootDir, opts.baseRef || "", {
          skippedFolders: readSkippedFolders(standardsDir),
          newFilesList: env.AUTOMATION_SA_NEW_FILES_LIST,
        })
      : null;
  const limitSources = repository && readLimitSources(rootDir, opts, repository);
  const snapshot = repository && { ...repository, hasChangedSettings: limitSources.hasChanged };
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

function runSerially({ enabledTools, shared }) {
  const resultsByTool = {};
  let allOk = true;
  for (const tool of enabledTools) {
    const result = executeBatchTool(tool, shared);
    resultsByTool[tool] = result;
    if (!result.ok) allOk = false;
  }
  return { ok: allOk, orderedTools: [...enabledTools], resultsByTool, snapshot: shared.snapshot };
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
  return { ...batch, snapshot: shared.snapshot };
}

export function runStaticAnalysisCheck(opts) {
  return runStaticAnalysisBatch({ ...opts, tools: [opts.tool], isolateErrors: false })
    .resultsByTool[opts.tool];
}
