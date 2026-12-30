import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { STATIC_ANALYSIS_TOOL_REGISTRY } from "#automation-core/types";

export const DEFAULT_STATIC_ANALYSIS_CONCURRENCY = 4;

const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/u;

const EXCLUSIVE_WORKSPACE_POLICY = Object.freeze({
  exclusive: true,
  domains: Object.freeze(["workspace"]),
});

const CONCURRENT_TOOLS = new Map(
  Object.entries(STATIC_ANALYSIS_TOOL_REGISTRY).filter(
    ([, { concurrencyDomains }]) => concurrencyDomains,
  ),
);

function hasSnapshotCrossToolHazard(tool, snapshot) {
  const { files: toolFiles, concurrencyDomains } = CONCURRENT_TOOLS.get(tool);
  const matchesTool = (file) => toolFiles.test(file);
  const symlinkFiles = snapshot.symlinkFiles ?? [];
  if (symlinkFiles.some((file) => matchesTool(file))) {
    return true;
  }
  const unguarded = [...CONCURRENT_TOOLS.values()].filter(
    (other) => !other.concurrencyDomains.some((domain) => concurrencyDomains.includes(domain)),
  );
  const matchesOther = (file) => unguarded.some(({ files }) => files.test(file));
  const filesToCheck = snapshot.changedAll
    ? [...new Set([...(snapshot.repoFiles ?? []), ...snapshot.changedAll])]
    : (snapshot.repoFiles ?? []);
  return filesToCheck.some((file) => matchesTool(file) && matchesOther(file));
}

export function resolveStaticAnalysisConcurrency(
  env = process.env,
  availableParallelism = os.availableParallelism(),
) {
  const raw = String(env?.STATIC_ANALYSIS_CONCURRENCY ?? "").trim();
  if (raw !== "") {
    if (POSITIVE_INTEGER_PATTERN.test(raw)) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 1) {
        return parsed;
      }
    }
    throw new RangeError(
      `Invalid STATIC_ANALYSIS_CONCURRENCY value ${JSON.stringify(raw)}: expected a positive integer.`,
    );
  }
  const cpus = Math.max(1, Math.floor(availableParallelism));
  return Math.min(DEFAULT_STATIC_ANALYSIS_CONCURRENCY, cpus);
}

function resolveRealPath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function isPathInsideRoot(rootDir, targetDir) {
  const trimmed = String(targetDir || "").trim();
  if (!trimmed || !rootDir) return false;
  const realRoot = resolveRealPath(rootDir);
  const realTarget = resolveRealPath(trimmed);
  return realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`);
}

export function getToolConcurrencyPolicy(tool, snapshot = null, options = {}) {
  const domains = CONCURRENT_TOOLS.get(tool)?.concurrencyDomains;
  if (!domains) return EXCLUSIVE_WORKSPACE_POLICY;
  const policy = { exclusive: false, domains };
  if (
    isPathInsideRoot(options.rootDir, options.standardsDir) ||
    isPathInsideRoot(options.rootDir, options.actionDir)
  ) {
    return EXCLUSIVE_WORKSPACE_POLICY;
  }
  if (!snapshot) return policy;
  return hasSnapshotCrossToolHazard(tool, snapshot) ? EXCLUSIVE_WORKSPACE_POLICY : policy;
}

export function canRunConcurrently(candidatePolicy, activePolicies) {
  if (activePolicies.length === 0) return true;
  if (candidatePolicy.exclusive) return false;
  for (const active of activePolicies) {
    if (active.exclusive) return false;
    for (const domain of candidatePolicy.domains) {
      if (active.domains.includes(domain)) return false;
    }
  }
  return true;
}

export function hasAnyConcurrentPair(tools, getPolicy = getToolConcurrencyPolicy) {
  for (let i = 0; i < tools.length; i += 1) {
    const policyA = getPolicy(tools[i]);
    if (policyA.exclusive) continue;
    for (let j = i + 1; j < tools.length; j += 1) {
      if (canRunConcurrently(getPolicy(tools[j]), [policyA])) return true;
    }
  }
  return false;
}

function findNextRunnableIndex(pending, activePolicies, getPolicy) {
  for (let i = 0; i < pending.length; i += 1) {
    if (canRunConcurrently(getPolicy(pending[i]), activePolicies)) {
      return i;
    }
  }
  return -1;
}

export async function runBoundedToolBatch({
  tools,
  concurrency,
  runTool,
  getPolicy = getToolConcurrencyPolicy,
  isolateErrors = true,
  onErrorResult,
  shouldAbort = () => false,
}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError(
      `Invalid concurrency ${String(concurrency)}: expected a positive integer.`,
    );
  }
  const orderedTools = [...tools];
  if (orderedTools.length === 0) {
    return { ok: true, orderedTools, resultsByTool: {} };
  }

  const pending = [...orderedTools];
  const active = new Map();
  const completedResults = new Map();
  const fatalErrors = new Map();
  let aborted = false;

  const startNextEligible = () => {
    while (!aborted && !shouldAbort() && active.size < concurrency && pending.length > 0) {
      const activePolicies = [...active.values()].map((entry) => entry.policy);
      const nextIndex = findNextRunnableIndex(pending, activePolicies, getPolicy);
      if (nextIndex === -1) break;
      const [tool] = pending.splice(nextIndex, 1);
      const policy = getPolicy(tool);
      const promise = Promise.resolve()
        .then(() => runTool(tool))
        .then(
          (result) => {
            completedResults.set(tool, result);
          },
          (error) => {
            if (isolateErrors && typeof onErrorResult === "function") {
              completedResults.set(tool, onErrorResult(tool, error));
              return;
            }
            fatalErrors.set(tool, error);
            aborted = true;
          },
        )
        .finally(() => {
          active.delete(tool);
        });
      active.set(tool, { policy, promise });
    }
  };

  startNextEligible();
  while (active.size > 0) {
    await Promise.race([...active.values()].map((entry) => entry.promise));
    startNextEligible();
  }

  if (fatalErrors.size > 0) {
    const firstFailedTool = orderedTools.find((tool) => fatalErrors.has(tool));
    throw fatalErrors.get(firstFailedTool);
  }

  const resultsByTool = {};
  let allOk = true;
  for (const tool of orderedTools) {
    const result = completedResults.get(tool);
    resultsByTool[tool] = result;
    if (!result?.ok) allOk = false;
  }
  return {
    ok: allOk,
    orderedTools,
    resultsByTool,
  };
}
