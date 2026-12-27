import os from "node:os";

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
  "ast-grep": Object.freeze({
    exclusive: false,
    domains: Object.freeze(["js-ts", "python", "go", "csharp", "shell"]),
  }),
  ruff: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["python", "toml"]),
  }),
  ty: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["python", "toml"]),
  }),
  tombi: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["toml"]),
  }),
  golangci: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["go"]),
  }),
  hadolint: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["dockerfile"]),
  }),
  yamllint: Object.freeze({
    exclusive: false,
    domains: Object.freeze(["yaml"]),
  }),
});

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

export function getToolConcurrencyPolicy(tool) {
  return TOOL_CONCURRENCY_POLICIES[tool] ?? EXCLUSIVE_WORKSPACE_POLICY;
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
    while (!aborted && active.size < concurrency && pending.length > 0) {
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
