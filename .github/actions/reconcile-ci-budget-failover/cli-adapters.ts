import { buildSimulatedBillingSummary, roundCurrency } from "./billing.ts";
import { buildManualOverride, type CliDependencies, type CliRunOptions } from "./cli-options.ts";
import { GitHubWorkflowDispatcher, type WorkflowDispatcher } from "./github-client.ts";
import {
  GitHubBillingMeter,
  type OverflowBudgetMeter,
  type PrimaryBudgetMeter,
  UbicloudInvoiceMeter,
} from "./meters.ts";
import { findTierById, getPrimaryTier } from "./policy.ts";
import { isFromEarlierUtcMonth } from "./state-machine.ts";
import {
  type BillingSnapshot,
  type CappedOverflowTier,
  type FailoverDecision,
  type FailoverPolicy,
  type ManualOverrideRequest,
  type OverflowBillingSnapshot,
  type RequeuePlan,
  type SpilloverRoleVariable,
  TIER_KINDS,
} from "./types.ts";
import {
  OrgVariableStore,
  parseTargetRepository,
  RepoVariableStore,
  type VariableStore,
} from "./variable-store.ts";

export type RunnerStateResolution =
  | {
      readonly ok: true;
      readonly currentTierId: string;
      readonly currentTierSince?: Date | undefined;
      readonly workflowsDisabled?: string | undefined;
      readonly currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>;
    }
  | {
      readonly ok: false;
      readonly currentTierId: string;
      readonly workflowsDisabled?: undefined;
      readonly currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

export function resolveVariableStore(
  options: CliRunOptions,
  deps?: CliDependencies,
): VariableStore | undefined {
  if (deps?.variableStore !== undefined) {
    return deps.variableStore;
  }
  if (options.token === undefined) {
    return undefined;
  }
  const config = {
    token: options.token,
    apiBaseUrl: options.apiBaseUrl,
    ...(deps?.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  };
  if (options.targetRepo !== undefined) {
    const { owner, repo } = parseTargetRepository(options.organization, options.targetRepo);
    return new RepoVariableStore(owner, repo, config);
  }
  if (options.organization !== undefined) {
    return new OrgVariableStore(options.organization, config);
  }
  return undefined;
}

export function resolvePrimaryMeter(
  options: CliRunOptions,
  deps?: CliDependencies,
): PrimaryBudgetMeter {
  if (deps?.primaryMeter !== undefined) {
    return deps.primaryMeter;
  }
  return new GitHubBillingMeter({
    token: options.token,
    billingToken: options.billingToken,
    enterprise: options.enterprise,
    organization: options.organization,
    apiBaseUrl: options.apiBaseUrl,
    repositoryVisibilityByName: options.repositoryVisibilityByName,
    ...(deps?.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  });
}

function resolveOverflowMeterForAdapter(
  adapter: CappedOverflowTier["meterAdapter"],
  options: CliRunOptions,
  deps?: CliDependencies,
): OverflowBudgetMeter | undefined {
  if (adapter === "none") {
    return undefined;
  }
  if (deps?.overflowMeter !== undefined) {
    return deps.overflowMeter;
  }
  return new UbicloudInvoiceMeter({
    token: options.overflowMeterToken,
    projectId: options.overflowMeterProjectId,
    apiBaseUrl: options.overflowApiBaseUrl,
    ...(deps?.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  });
}

export function resolveWorkflowDispatcher(
  options: CliRunOptions,
  deps?: CliDependencies,
): WorkflowDispatcher | undefined {
  if (deps?.workflowDispatcher !== undefined) {
    return deps.workflowDispatcher;
  }
  if (options.token === undefined) {
    return undefined;
  }
  return new GitHubWorkflowDispatcher({
    token: options.token,
    apiBaseUrl: options.apiBaseUrl,
    ...(deps?.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  });
}

export async function resolveCurrentRunnerState(
  options: CliRunOptions,
  primaryTierId: string,
  variableStore: VariableStore | undefined,
): Promise<RunnerStateResolution> {
  const defaultState = {
    currentTierId: options.currentTierId ?? primaryTierId,
    currentRoleValues: options.currentRoleValues,
  };
  const skipOrgReadForSimulation =
    options.targetRepo === undefined &&
    (options.simulatedSpendUsd !== undefined || options.simulatedOverflowSpendUsd !== undefined);
  if (variableStore === undefined || skipOrgReadForSimulation) {
    return { ok: true, ...defaultState };
  }
  try {
    const liveState = await variableStore.readRunnerState();
    return {
      ok: true,
      currentTierId: options.currentTierId ?? liveState.activeTierId ?? primaryTierId,
      currentTierSince: options.currentTierId === undefined ? liveState.activeTierSince : undefined,
      workflowsDisabled: liveState.workflowsDisabled,
      currentRoleValues: {
        ...liveState.roleValues,
        ...options.currentRoleValues,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorCode =
      variableStore.scope === "repository" ? "repo-state-unavailable" : "org-state-unavailable";
    return {
      ok: false,
      ...defaultState,
      errorCode,
      errorMessage: `Failed to read live ${variableStore.scope} runner state: ${message}`,
    };
  }
}

export function findRelevantOverflowTier(params: {
  readonly policy: FailoverPolicy;
  readonly runnerState: RunnerStateResolution;
  readonly billing: BillingSnapshot;
  readonly options: CliRunOptions;
}): CappedOverflowTier | undefined {
  const { policy, runnerState, billing, options } = params;
  if (options.targetTierId !== undefined || !runnerState.ok) {
    return undefined;
  }
  const primaryTier = getPrimaryTier(policy);
  const currentTier = findTierById(policy, runnerState.currentTierId) ?? primaryTier;
  if (!billing.ok) {
    return currentTier.kind === TIER_KINDS.CAPPED_OVERFLOW ? currentTier : undefined;
  }
  const currentIndex = Math.max(
    policy.tiers.findIndex((tier) => tier.id === currentTier.id),
    0,
  );
  if (
    currentIndex > 0 &&
    isFromEarlierUtcMonth(runnerState.currentTierSince, options.utcNow) &&
    billing.summary.utilizationPercent < primaryTier.tripPercent
  ) {
    return undefined;
  }
  if (currentTier.kind === TIER_KINDS.CAPPED_OVERFLOW) {
    return currentTier;
  }
  if (
    currentTier.kind === TIER_KINDS.PRIMARY_BUDGET &&
    billing.summary.utilizationPercent >= currentTier.tripPercent
  ) {
    const nextTier = policy.tiers[currentIndex + 1];
    if (nextTier !== undefined && nextTier.kind === TIER_KINDS.CAPPED_OVERFLOW) {
      return nextTier;
    }
  }
  return undefined;
}

export async function resolveOverflowBilling(params: {
  readonly overflowTier: CappedOverflowTier | undefined;
  readonly options: CliRunOptions;
  readonly deps?: CliDependencies | undefined;
}): Promise<OverflowBillingSnapshot | undefined> {
  const { overflowTier, options, deps } = params;
  if (overflowTier === undefined) {
    return undefined;
  }
  if (options.simulatedOverflowSpendUsd !== undefined) {
    return {
      ok: true,
      configured: true,
      spendUsd: roundCurrency(options.simulatedOverflowSpendUsd),
      source: "simulated",
    };
  }
  if (overflowTier.meterAdapter === "none") {
    return {
      ok: true,
      configured: false,
      spendUsd: null,
      source: "none",
    };
  }
  const overflowMeter = resolveOverflowMeterForAdapter(overflowTier.meterAdapter, options, deps);
  if (overflowMeter === undefined || overflowMeter.adapterId !== overflowTier.meterAdapter) {
    return {
      ok: false,
      errorCode: "overflow-meter-adapter-mismatch",
      errorMessage: `Expected overflow meter adapter '${overflowTier.meterAdapter}', got '${overflowMeter?.adapterId ?? "none"}'.`,
    };
  }
  return overflowMeter.readOverflowBilling(options.utcNow);
}

export async function resolvePrimaryBillingSnapshot(
  runnerState: RunnerStateResolution,
  options: CliRunOptions,
  policy: FailoverPolicy,
  primaryMeter: PrimaryBudgetMeter,
): Promise<BillingSnapshot> {
  if (!runnerState.ok) {
    return {
      ok: false,
      errorCode: runnerState.errorCode,
      errorMessage: runnerState.errorMessage,
    };
  }
  if (options.simulatedSpendUsd === undefined) {
    return primaryMeter.readPrimaryBilling(policy, options.utcNow);
  }
  return {
    ok: true,
    summary: buildSimulatedBillingSummary(options.simulatedSpendUsd, policy, options.utcNow),
  };
}

// Why: an override on top of an unknown state would lose track of who turned WORKFLOWS_DISABLED on.
export function resolveManualOverride(
  runnerState: RunnerStateResolution,
  options: CliRunOptions,
): ManualOverrideRequest | undefined {
  return runnerState.ok ? buildManualOverride(options) : undefined;
}

export async function applyLiveEffects(params: {
  readonly effectiveDryRun: boolean;
  readonly decision: FailoverDecision;
  readonly requeuePlan: RequeuePlan;
  readonly variableStore: VariableStore | undefined;
  readonly workflowDispatcher: WorkflowDispatcher | undefined;
}): Promise<{
  readonly appliedPatchCount: number;
  readonly dispatchedRequeueCount: number;
}> {
  const { effectiveDryRun, decision, requeuePlan, variableStore, workflowDispatcher } = params;
  if (effectiveDryRun || decision.failClosed) {
    return { appliedPatchCount: 0, dispatchedRequeueCount: 0 };
  }
  let appliedPatchCount = 0;
  if (variableStore !== undefined && decision.changed) {
    appliedPatchCount = await variableStore.applySpilloverPatches(
      decision.patches,
      decision.nextTierId,
      decision.workflowsSwitch ?? "keep",
    );
  }
  let dispatchedRequeueCount = 0;
  if (workflowDispatcher !== undefined) {
    for (const dispatch of requeuePlan.dispatches) {
      await workflowDispatcher.dispatchFreshWorkflow(dispatch);
      dispatchedRequeueCount += 1;
    }
  }
  return { appliedPatchCount, dispatchedRequeueCount };
}
