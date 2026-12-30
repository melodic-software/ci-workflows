import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AST_GREP_PATTERN,
  DOCKERFILE_PATTERN,
  GLTF_PATTERN,
  GO_MODULE_PATTERN,
  GO_PATTERN,
  JQ_PATTERN,
  YAML_PATTERN,
} from "./git-snapshots.mjs";

export const DEFAULT_STATIC_ANALYSIS_CONCURRENCY = 4;

const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/u;

const EXCLUSIVE_WORKSPACE_POLICY = Object.freeze({
  exclusive: true,
  domains: Object.freeze(["workspace"]),
});

const TOOL_CONCURRENCY_POLICIES = Object.freeze({
  biome: EXCLUSIVE_WORKSPACE_POLICY,
  knip: EXCLUSIVE_WORKSPACE_POLICY,
  "osv-scanner": EXCLUSIVE_WORKSPACE_POLICY,
  ruff: EXCLUSIVE_WORKSPACE_POLICY,
  ty: EXCLUSIVE_WORKSPACE_POLICY,
  tombi: EXCLUSIVE_WORKSPACE_POLICY,
  gdscript: EXCLUSIVE_WORKSPACE_POLICY,
  sqruff: EXCLUSIVE_WORKSPACE_POLICY,
  "ast-grep": Object.freeze({
    exclusive: false,
    domains: Object.freeze(["js-ts", "python", "go", "csharp", "shell"]),
  }),
  golangci: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["go", "yaml"]),
  }),
  hadolint: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["dockerfile"]),
  }),
  yamllint: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["yaml"]),
  }),
  jq: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["jq"]),
  }),
  gltf: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["gltf"]),
  }),
});

const CONCURRENT_TOOL_FILE_PATTERNS = Object.freeze({
  "ast-grep": (file) => AST_GREP_PATTERN.test(file),
  golangci: (file) => GO_PATTERN.test(file) || GO_MODULE_PATTERN.test(file),
  hadolint: (file) => DOCKERFILE_PATTERN.test(file),
  yamllint: (file) => YAML_PATTERN.test(file),
  jq: (file) => JQ_PATTERN.test(file),
  gltf: (file) => GLTF_PATTERN.test(file),
});

function hasSnapshotCrossToolHazard(tool, snapshot) {
  const matchesTool = CONCURRENT_TOOL_FILE_PATTERNS[tool];
  if (!matchesTool || !snapshot) return false;
  const symlinkFiles = snapshot.symlinkFiles ?? [];
  if (symlinkFiles.some((file) => matchesTool(file))) {
    return true;
  }
  const otherPatterns = Object.entries(CONCURRENT_TOOL_FILE_PATTERNS)
    .filter(([otherTool]) => otherTool !== tool)
    .map(([, predicate]) => predicate);
  const filesToCheck = snapshot.changedAll
    ? [...new Set([...(snapshot.repoFiles ?? []), ...snapshot.changedAll])]
    : (snapshot.repoFiles ?? []);
  return filesToCheck.some(
    (file) => matchesTool(file) && otherPatterns.some((matchesOther) => matchesOther(file)),
  );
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
  const policy = TOOL_CONCURRENCY_POLICIES[tool] ?? EXCLUSIVE_WORKSPACE_POLICY;
  if (policy.exclusive) return policy;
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
