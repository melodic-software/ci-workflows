import { roundCurrency } from "./billing.ts";
import type { CliDependencies, CliExecutionResult, CliRunOptions } from "./cli-options.ts";
import { getPauseTier, getPrimaryTier } from "./policy.ts";
import { evaluateRepositoryOverride } from "./repository-routing.ts";
import { planFreshEventRequeues } from "./requeue.ts";
import { renderFailoverStepSummary, serializeGitHubOutputs } from "./summary.ts";
import {
  type FailoverDecision,
  type FailoverPolicy,
  type OverflowBillingSnapshot,
  type PolicyProvenance,
  REPOSITORY_ROUTING_STRATEGIES,
  type RepositoryOverrideDecision,
  TRANSITION_REASONS,
} from "./types.ts";
import { parseTargetRepository, RepoVariableStore, type VariableStore } from "./variable-store.ts";
import { withRepositoryWorkflowsSwitch } from "./workflows-switch.ts";

export async function runCanaryCleanup(
  options: CliRunOptions,
  policy: FailoverPolicy,
  policyProvenance: PolicyProvenance,
  variableStore: VariableStore | undefined,
): Promise<CliExecutionResult> {
  if (options.targetRepo === undefined) {
    throw new Error(
      "Refused cleanup-canary: target-repo must be set; organization variables can never be deleted.",
    );
  }
  const primaryTier = getPrimaryTier(policy);
  let cleanedCanaryVariables: readonly string[] = [];
  if (!options.dryRun) {
    if (
      variableStore === undefined ||
      variableStore.scope !== "repository" ||
      variableStore.cleanupCanaryVariables === undefined
    ) {
      throw new Error(
        "cleanup-canary requires a repository-scoped VariableStore with credentials.",
      );
    }
    cleanedCanaryVariables = await variableStore.cleanupCanaryVariables(getPauseTier(policy).id);
  }

  const protectedReserveUsd = roundCurrency(
    (primaryTier.monthlyBudgetUsd * primaryTier.protectedReservePercent) / 100,
  );
  const decision: FailoverDecision = Object.freeze({
    previousTierId: primaryTier.id,
    nextTierId: primaryTier.id,
    nextTierDisplayName: primaryTier.displayName,
    changed: cleanedCanaryVariables.length > 0,
    overrideApplied: false,
    failClosed: false,
    reason: TRANSITION_REASONS.STEADY,
    patches: Object.freeze([]),
    alerts: Object.freeze([]),
    metrics: Object.freeze({
      privateSpendUsd: null,
      utilizationPercent: null,
      projected30DaySpendUsd: null,
      remainingBudgetUsd: null,
      protectedReserveUsd,
      overflowSpendUsd: null,
      utcDateIso: options.utcNow.toISOString(),
    }),
    hostedRolesUntouched: true,
  });
  const requeuePlan = planFreshEventRequeues([], {
    maxRequeuesPerRunKey: policy.maxRequeuesPerRunKey,
  });
  const targetScope = variableStore
    ? `${variableStore.scope}:${variableStore.targetLabel}`
    : `repository:${options.targetRepo}`;
  const summaryContext = {
    decision,
    requeuePlan,
    dryRun: options.dryRun,
    appliedPatchCount: 0,
    dispatchedRequeueCount: 0,
    policyProvenance,
    targetScope,
    cleanedCanaryVariables,
  };
  return {
    exitCode: 0,
    dryRun: options.dryRun,
    policyProvenance,
    decision,
    requeuePlan,
    appliedPatchCount: 0,
    dispatchedRequeueCount: 0,
    cleanedCanaryVariables,
    summaryMarkdown: renderFailoverStepSummary(summaryContext),
    outputsText: serializeGitHubOutputs(summaryContext),
  };
}

function resolveRepoStoreFactory(
  options: CliRunOptions,
  deps?: CliDependencies,
): ((owner: string, repo: string) => VariableStore) | undefined {
  if (deps?.createRepoVariableStore !== undefined) {
    return deps.createRepoVariableStore;
  }
  if (options.repoOverrideToken === undefined) {
    return undefined;
  }
  const config = {
    token: options.repoOverrideToken,
    apiBaseUrl: options.apiBaseUrl,
    ...(deps?.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  };
  return (owner, repo) => new RepoVariableStore(owner, repo, config);
}

async function applySingleRepositoryOverrideEffects(params: {
  readonly policy: FailoverPolicy;
  readonly effectiveDryRun: boolean;
  readonly strategy: RepositoryOverrideDecision["strategy"];
  readonly evaluated: RepositoryOverrideDecision;
  readonly repoStore: VariableStore | undefined;
}): Promise<{
  readonly appliedPatchCount: number;
  readonly cleanedVariables?: readonly string[] | undefined;
}> {
  const { policy, effectiveDryRun, strategy, evaluated, repoStore } = params;
  if (effectiveDryRun || evaluated.failClosed || !evaluated.changed || repoStore === undefined) {
    return { appliedPatchCount: 0 };
  }
  if (
    strategy === REPOSITORY_ROUTING_STRATEGIES.INHERIT_ORG &&
    repoStore.cleanupCanaryVariables !== undefined
  ) {
    const cleanedVariables = await repoStore.cleanupCanaryVariables(getPauseTier(policy).id);
    return { appliedPatchCount: 0, cleanedVariables };
  }
  const appliedPatchCount = await repoStore.applySpilloverPatches(
    evaluated.patches,
    evaluated.nextTierId,
    evaluated.workflowsSwitch ?? "keep",
  );
  return { appliedPatchCount };
}

function buildFailedRepositoryOverrideDecision(
  override: FailoverPolicy["repositoryOverrides"][number],
  orgTierId: string,
  error: unknown,
): RepositoryOverrideDecision {
  const message = error instanceof Error ? error.message : String(error);
  return Object.freeze({
    repository: override.repository,
    strategy: override.strategy,
    reason: override.reason,
    previousTierId: orgTierId,
    nextTierId: orgTierId,
    changed: false,
    failClosed: true,
    patches: Object.freeze([]),
    appliedPatchCount: 0,
    errorMessage: `Repository override reconciliation failed: ${message}`,
  });
}

async function reconcileSingleRepositoryOverride(params: {
  readonly policy: FailoverPolicy;
  readonly override: FailoverPolicy["repositoryOverrides"][number];
  readonly options: CliRunOptions;
  readonly orgDecision: FailoverDecision;
  readonly orgStateReadable: boolean;
  readonly overflowBilling?: OverflowBillingSnapshot | undefined;
  readonly effectiveDryRun: boolean;
  readonly createStore: (owner: string, repo: string) => VariableStore;
}): Promise<RepositoryOverrideDecision> {
  const {
    policy,
    override,
    options,
    orgDecision,
    orgStateReadable,
    overflowBilling,
    effectiveDryRun,
    createStore,
  } = params;
  try {
    const { owner, repo } = parseTargetRepository(options.organization, override.repository);
    const repoStore = createStore(owner, repo);
    const liveState = await repoStore.readRunnerState();
    const evaluated = withRepositoryWorkflowsSwitch(
      policy,
      liveState,
      evaluateRepositoryOverride({
        policy,
        override,
        orgDecision,
        orgStateReadable,
        overflowBilling,
        currentTierId: liveState.activeTierId,
        currentRoleValues: liveState.roleValues,
      }),
    );
    const { appliedPatchCount, cleanedVariables } = await applySingleRepositoryOverrideEffects({
      policy,
      effectiveDryRun,
      strategy: override.strategy,
      evaluated,
      repoStore,
    });
    return Object.freeze({
      ...evaluated,
      appliedPatchCount,
      ...(cleanedVariables === undefined ? {} : { cleanedVariables }),
    });
  } catch (error) {
    return buildFailedRepositoryOverrideDecision(override, orgDecision.nextTierId, error);
  }
}

export async function reconcileRepositoryOverrides(params: {
  readonly policy: FailoverPolicy;
  readonly options: CliRunOptions;
  readonly deps?: CliDependencies | undefined;
  readonly orgDecision: FailoverDecision;
  readonly orgStateReadable: boolean;
  readonly overflowBilling?: OverflowBillingSnapshot | undefined;
  readonly effectiveDryRun: boolean;
}): Promise<readonly RepositoryOverrideDecision[]> {
  const { policy, options, deps, orgDecision, orgStateReadable, overflowBilling, effectiveDryRun } =
    params;
  if (options.targetRepo !== undefined || policy.repositoryOverrides.length === 0) {
    return Object.freeze([]);
  }
  const createStore = resolveRepoStoreFactory(options, deps);
  if (createStore === undefined) {
    const missingTokenError = new Error(
      "Missing least-privilege repo-override-token (REPO_OVERRIDE_TOKEN) required to reconcile policy.repositoryOverrides in organization mode; refusing to fall back to the organization token.",
    );
    return Object.freeze(
      policy.repositoryOverrides.map((override) =>
        buildFailedRepositoryOverrideDecision(override, orgDecision.nextTierId, missingTokenError),
      ),
    );
  }
  const results: RepositoryOverrideDecision[] = [];
  for (const override of policy.repositoryOverrides) {
    results.push(
      await reconcileSingleRepositoryOverride({
        policy,
        override,
        options,
        orgDecision,
        orgStateReadable,
        overflowBilling,
        effectiveDryRun,
        createStore,
      }),
    );
  }
  return Object.freeze(results);
}
