import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { isPlainObject } from "#automation-core/types";
import {
  type ActionOptionSpec,
  loadOptionsOverlay,
  mergeActionOptions,
} from "#scripts/merge-action-options";

import workflowCommands from "../../scripts/workflow-commands.cjs";
import { buildSimulatedBillingSummary, roundCurrency } from "./billing.ts";
import { GitHubWorkflowDispatcher, type WorkflowDispatcher } from "./github-client.ts";
import {
  GitHubBillingMeter,
  type OverflowBudgetMeter,
  type PrimaryBudgetMeter,
  UbicloudInvoiceMeter,
} from "./meters.ts";
import {
  findTierById,
  getPrimaryTier,
  loadFailoverPolicyWithProvenance,
  PolicyValidationError,
} from "./policy.ts";
import {
  assertOverridesAllowedForCallingRepository,
  assertRawOverridesAllowedForCallingRepository,
  evaluateRepositoryOverride,
  policyNeedsOverflowMeterForOverrides,
  resolveCallingRepositoryVisibility,
} from "./repository-routing.ts";
import { planFreshEventRequeues } from "./requeue.ts";
import { evaluateFailoverTransition, isFromEarlierUtcMonth } from "./state-machine.ts";
import { renderFailoverStepSummary, serializeGitHubOutputs } from "./summary.ts";
import {
  type BillingSnapshot,
  type CappedOverflowTier,
  type CasualtyRunCandidate,
  type FailoverDecision,
  type FailoverPolicy,
  type ManualOverrideRequest,
  type OverflowBillingSnapshot,
  type PolicyProvenance,
  REPOSITORY_ROUTING_STRATEGIES,
  type RepositoryOverrideDecision,
  type RequeuePlan,
  type SpilloverRoleVariable,
  TIER_KINDS,
  TRANSITION_REASONS,
} from "./types.ts";
import {
  OrgVariableStore,
  parseTargetRepository,
  RepoVariableStore,
  type VariableStore,
} from "./variable-store.ts";

const OPTION_SPECS: readonly ActionOptionSpec[] = [
  { key: "dry-run", envVar: "DRY_RUN", defaultValue: "true" },
  { key: "policy-path", envVar: "POLICY_PATH" },
  { key: "simulated-spend", envVar: "SIMULATED_SPEND" },
  { key: "simulated-overflow-spend", envVar: "SIMULATED_OVERFLOW_SPEND" },
  { key: "target-tier", envVar: "TARGET_TIER" },
  { key: "override-reason", envVar: "OVERRIDE_REASON" },
  { key: "enterprise", envVar: "ENTERPRISE_SLUG" },
  { key: "organization", envVar: "ORGANIZATION_NAME" },
  { key: "target-repo", envVar: "TARGET_REPO" },
  { key: "cleanup-canary", envVar: "CLEANUP_CANARY", defaultValue: "false" },
  { key: "overflow-meter-project-id", envVar: "OVERFLOW_METER_PROJECT_ID" },
];

const FORBIDDEN_OPTION_KEYS = [
  "token",
  "billing-token",
  "overflow-meter-token",
  "repo-override-token",
] as const;

export interface CliRunOptions {
  readonly dryRun: boolean;
  readonly policyPath?: string | undefined;
  readonly simulatedSpendUsd?: number | undefined;
  readonly simulatedOverflowSpendUsd?: number | undefined;
  readonly targetTierId?: string | undefined;
  readonly overrideReason?: string | undefined;
  readonly enterprise?: string | undefined;
  readonly organization?: string | undefined;
  readonly targetRepo?: string | undefined;
  readonly cleanupCanary: boolean;
  readonly token?: string | undefined;
  readonly billingToken?: string | undefined;
  readonly overflowMeterToken?: string | undefined;
  readonly repoOverrideToken?: string | undefined;
  readonly overflowMeterProjectId?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly overflowApiBaseUrl?: string | undefined;
  readonly currentTierId?: string | undefined;
  readonly currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>;
  readonly requeueCandidates: readonly CasualtyRunCandidate[];
  readonly priorRequeueCounts: Readonly<Record<string, number>>;
  readonly repositoryVisibilityByName?: Readonly<Record<string, string>> | undefined;
  readonly callingRepository?: string | undefined;
  readonly callingRepositoryVisibility?: string | undefined;
  readonly isGitHubActions?: boolean | undefined;
  readonly utcNow: Date;
}

export interface CliDependencies {
  readonly variableStore?: VariableStore | undefined;
  readonly createRepoVariableStore?: ((owner: string, repo: string) => VariableStore) | undefined;
  readonly primaryMeter?: PrimaryBudgetMeter | undefined;
  readonly overflowMeter?: OverflowBudgetMeter | undefined;
  readonly workflowDispatcher?: WorkflowDispatcher | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export interface CliExecutionResult {
  readonly exitCode: number;
  readonly dryRun: boolean;
  readonly policyProvenance: PolicyProvenance;
  readonly decision: FailoverDecision;
  readonly requeuePlan: RequeuePlan;
  readonly appliedPatchCount: number;
  readonly dispatchedRequeueCount: number;
  readonly repositoryOverrideDecisions?: readonly RepositoryOverrideDecision[] | undefined;
  readonly cleanedCanaryVariables?: readonly string[] | undefined;
  readonly summaryMarkdown: string;
  readonly outputsText: string;
}

function parseBooleanFlag(raw: string | undefined, defaultValue: boolean): boolean {
  const normalized = trimOptional(raw)?.toLowerCase();
  if (normalized === undefined) {
    return defaultValue;
  }
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new Error(`Invalid boolean value '${raw}'`);
}

function parseOptionalNumber(raw: string | undefined): number | undefined {
  const text = trimOptional(raw);
  if (text === undefined) {
    return undefined;
  }
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Expected non-negative number, got '${raw}'`);
  }
  return parsed;
}

function parseOptionalJson<T>(raw: string | undefined, fallback: T): T {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  return JSON.parse(raw) as T;
}

function parseUtcDate(raw: string | undefined): Date {
  const text = trimOptional(raw);
  if (text === undefined) {
    return new Date();
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid UTC timestamp '${raw}'`);
  }
  return parsed;
}

function trimOptional(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalPolicyPath(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new PolicyValidationError(
      "Explicit policy-path must be a non-empty file path (refusing to fall back to bundled default).",
    );
  }
  return trimmed;
}

function assertNoEmptyExplicitPolicyPathInOverlay(env: NodeJS.ProcessEnv): void {
  const overlay = loadOptionsOverlay({ env, forbiddenKeys: FORBIDDEN_OPTION_KEYS });
  if (!Object.hasOwn(overlay, "policy-path")) {
    return;
  }
  const value = overlay["policy-path"];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PolicyValidationError(
      "Explicit policy-path in options-json must be a non-empty file path (refusing to fall back to bundled default).",
    );
  }
}

export function parseCliOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): CliRunOptions {
  assertNoEmptyExplicitPolicyPathInOverlay(env);
  const merged = mergeActionOptions({
    env,
    specs: OPTION_SPECS,
    forbiddenKeys: FORBIDDEN_OPTION_KEYS,
  });

  const dryRun = parseBooleanFlag(merged.DRY_RUN, true);
  const policyPath = parseOptionalPolicyPath(merged.POLICY_PATH);
  const simulatedSpendUsd = parseOptionalNumber(merged.SIMULATED_SPEND);
  const simulatedOverflowSpendUsd = parseOptionalNumber(merged.SIMULATED_OVERFLOW_SPEND);
  const targetTierId = trimOptional(merged.TARGET_TIER);
  const overrideReason = trimOptional(merged.OVERRIDE_REASON);
  const enterprise = trimOptional(merged.ENTERPRISE_SLUG);
  const organization = trimOptional(merged.ORGANIZATION_NAME);
  const targetRepo = trimOptional(merged.TARGET_REPO);
  const cleanupCanary = parseBooleanFlag(merged.CLEANUP_CANARY, false);
  const token = trimOptional(env.FAILOVER_TOKEN) ?? trimOptional(env.GITHUB_TOKEN);
  const billingToken = trimOptional(env.BILLING_TOKEN) ?? token;
  const overflowMeterToken = trimOptional(env.OVERFLOW_METER_TOKEN);
  const repoOverrideToken = trimOptional(env.REPO_OVERRIDE_TOKEN);
  const overflowMeterProjectId = trimOptional(merged.OVERFLOW_METER_PROJECT_ID);
  const apiBaseUrl = trimOptional(merged.GITHUB_API_URL);
  const overflowApiBaseUrl = trimOptional(merged.OVERFLOW_API_URL);
  const currentTierId = trimOptional(merged.CURRENT_TIER_ID);
  const currentRoleValues = parseOptionalJson<Partial<Record<SpilloverRoleVariable, string>>>(
    merged.CURRENT_ROLE_VALUES_JSON,
    {},
  );
  const requeueCandidates = parseOptionalJson<CasualtyRunCandidate[]>(
    merged.REQUEUE_CANDIDATES_JSON,
    [],
  );
  const priorRequeueCounts = parseOptionalJson<Record<string, number>>(
    merged.PRIOR_REQUEUE_COUNTS_JSON,
    {},
  );
  const repositoryVisibilityByName = merged.REPO_VISIBILITY_JSON
    ? parseOptionalJson<Record<string, string>>(merged.REPO_VISIBILITY_JSON, {})
    : undefined;
  const callingRepository = trimOptional(env.GITHUB_REPOSITORY);
  const isGitHubActions = trimOptional(env.GITHUB_ACTIONS)?.toLowerCase() === "true";
  const callingRepositoryVisibility = resolveCallingRepositoryVisibility({
    callingRepository,
    envVisibility: env.REPOSITORY_VISIBILITY,
    eventPath: env.GITHUB_EVENT_PATH,
    repositoryVisibilityByName,
  });
  const utcNow = parseUtcDate(merged.UTC_NOW);

  return {
    dryRun,
    policyPath,
    simulatedSpendUsd,
    simulatedOverflowSpendUsd,
    targetTierId,
    overrideReason,
    enterprise,
    organization,
    targetRepo,
    cleanupCanary,
    token,
    billingToken,
    overflowMeterToken,
    repoOverrideToken,
    overflowMeterProjectId,
    apiBaseUrl,
    overflowApiBaseUrl,
    currentTierId,
    currentRoleValues,
    requeueCandidates,
    priorRequeueCounts,
    repositoryVisibilityByName,
    callingRepository,
    callingRepositoryVisibility,
    isGitHubActions,
    utcNow,
  };
}

function resolveVariableStore(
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

function resolvePrimaryMeter(options: CliRunOptions, deps?: CliDependencies): PrimaryBudgetMeter {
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

function resolveWorkflowDispatcher(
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

type RunnerStateResolution =
  | {
      readonly ok: true;
      readonly currentTierId: string;
      readonly currentTierSince?: Date | undefined;
      readonly currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>;
    }
  | {
      readonly ok: false;
      readonly currentTierId: string;
      readonly currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

async function resolveCurrentRunnerState(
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

function findRelevantOverflowTier(params: {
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

async function resolveOverflowBilling(params: {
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

function buildManualOverride(options: CliRunOptions): ManualOverrideRequest | undefined {
  if (options.targetTierId === undefined) {
    return undefined;
  }
  return {
    targetTierId: options.targetTierId,
    reason: options.overrideReason,
  };
}

function computeEffectiveDryRun(options: CliRunOptions): boolean {
  const hasSimulation =
    options.simulatedSpendUsd !== undefined || options.simulatedOverflowSpendUsd !== undefined;
  const isOrgSimulation = options.targetRepo === undefined && hasSimulation;
  return options.dryRun || isOrgSimulation;
}

async function runCanaryCleanup(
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
    cleanedCanaryVariables = await variableStore.cleanupCanaryVariables();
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

async function applyLiveEffects(params: {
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

async function resolvePrimaryBillingSnapshot(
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
  readonly effectiveDryRun: boolean;
  readonly strategy: RepositoryOverrideDecision["strategy"];
  readonly evaluated: RepositoryOverrideDecision;
  readonly repoStore: VariableStore | undefined;
}): Promise<{
  readonly appliedPatchCount: number;
  readonly cleanedVariables?: readonly string[] | undefined;
}> {
  const { effectiveDryRun, strategy, evaluated, repoStore } = params;
  if (effectiveDryRun || evaluated.failClosed || !evaluated.changed || repoStore === undefined) {
    return { appliedPatchCount: 0 };
  }
  if (
    strategy === REPOSITORY_ROUTING_STRATEGIES.INHERIT_ORG &&
    repoStore.cleanupCanaryVariables !== undefined
  ) {
    const cleanedVariables = await repoStore.cleanupCanaryVariables();
    return { appliedPatchCount: 0, cleanedVariables };
  }
  const appliedPatchCount = await repoStore.applySpilloverPatches(
    evaluated.patches,
    evaluated.nextTierId,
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
  readonly createStore: ((owner: string, repo: string) => VariableStore) | undefined;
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
    const repoStore = createStore?.(owner, repo);
    let currentTierId: string | undefined;
    let currentRoleValues: Partial<Record<SpilloverRoleVariable, string>> = {};

    if (repoStore !== undefined) {
      const liveState = await repoStore.readRunnerState();
      currentTierId = liveState.activeTierId;
      currentRoleValues = liveState.roleValues;
    }

    const evaluated = evaluateRepositoryOverride({
      policy,
      override,
      orgDecision,
      orgStateReadable,
      overflowBilling,
      currentTierId,
      currentRoleValues,
    });

    const { appliedPatchCount, cleanedVariables } = await applySingleRepositoryOverrideEffects({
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

async function reconcileRepositoryOverrides(params: {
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

export async function runFailoverCli(
  options: CliRunOptions,
  deps?: CliDependencies,
): Promise<CliExecutionResult> {
  const { policy, provenance: policyProvenance } = loadFailoverPolicyWithProvenance(
    options.policyPath,
    (parsed) => {
      if (isPlainObject(parsed)) {
        assertRawOverridesAllowedForCallingRepository(parsed.repositoryOverrides, options);
      }
    },
  );
  assertOverridesAllowedForCallingRepository(policy, options);
  const variableStore = resolveVariableStore(options, deps);

  if (options.cleanupCanary) {
    return runCanaryCleanup(options, policy, policyProvenance, variableStore);
  }

  const primaryTier = getPrimaryTier(policy);
  const primaryMeter = resolvePrimaryMeter(options, deps);
  const workflowDispatcher = resolveWorkflowDispatcher(options, deps);

  const runnerState = await resolveCurrentRunnerState(options, primaryTier.id, variableStore);
  const effectiveDryRun = computeEffectiveDryRun(options);
  const billing = await resolvePrimaryBillingSnapshot(runnerState, options, policy, primaryMeter);

  const orgOverflowTier = findRelevantOverflowTier({
    policy,
    runnerState,
    billing,
    options,
  });
  const overrideOverflowTier =
    options.targetRepo === undefined ? policyNeedsOverflowMeterForOverrides(policy) : undefined;
  const overflowTier = orgOverflowTier ?? overrideOverflowTier;
  const overflowBilling = await resolveOverflowBilling({
    overflowTier,
    options,
    deps,
  });

  const decision = evaluateFailoverTransition({
    policy,
    currentTierId: runnerState.currentTierId,
    currentTierSince: runnerState.ok ? runnerState.currentTierSince : undefined,
    currentRoleValues: runnerState.currentRoleValues,
    utcNow: options.utcNow,
    billing,
    overflowBilling,
    manualOverride: buildManualOverride(options),
  });

  const requeuePlan = planFreshEventRequeues(options.requeueCandidates, {
    maxRequeuesPerRunKey: policy.maxRequeuesPerRunKey,
    priorRequeueCounts: options.priorRequeueCounts,
  });

  let appliedPatchCount = 0;
  let dispatchedRequeueCount = 0;
  let orgApplyError: string | undefined;
  try {
    const effects = await applyLiveEffects({
      effectiveDryRun,
      decision,
      requeuePlan,
      variableStore,
      workflowDispatcher,
    });
    appliedPatchCount = effects.appliedPatchCount;
    dispatchedRequeueCount = effects.dispatchedRequeueCount;
  } catch (error) {
    if (options.targetRepo !== undefined || policy.repositoryOverrides.length === 0) {
      throw error;
    }
    orgApplyError = error instanceof Error ? error.message : String(error);
  }

  const repositoryOverrideDecisions = await reconcileRepositoryOverrides({
    policy,
    options,
    deps,
    orgDecision: decision,
    orgStateReadable: runnerState.ok,
    overflowBilling,
    effectiveDryRun,
  });

  const targetScope =
    variableStore === undefined ? undefined : `${variableStore.scope}:${variableStore.targetLabel}`;
  const summaryContext = {
    decision,
    requeuePlan,
    dryRun: effectiveDryRun,
    appliedPatchCount,
    dispatchedRequeueCount,
    policyProvenance,
    repositoryOverrideDecisions,
    orgApplyError,
    targetScope,
  };

  const hasOverrideFailure = repositoryOverrideDecisions.some((item) => item.failClosed);
  return {
    exitCode: hasOverrideFailure || orgApplyError !== undefined ? 1 : 0,
    dryRun: effectiveDryRun,
    policyProvenance,
    decision,
    requeuePlan,
    appliedPatchCount,
    dispatchedRequeueCount,
    ...(repositoryOverrideDecisions.length > 0 ? { repositoryOverrideDecisions } : {}),
    summaryMarkdown: renderFailoverStepSummary(summaryContext),
    outputsText: serializeGitHubOutputs(summaryContext),
  };
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const options = parseCliOptionsFromEnv(env);
  const result = await runFailoverCli(options);

  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, result.outputsText, "utf8");
  }
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, result.summaryMarkdown, "utf8");
  }
  process.stdout.write(`${result.summaryMarkdown}\n`);
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `::error::reconcile-ci-budget-failover: ${workflowCommands.escapeData(message)}\n`,
      );
      process.exitCode = 1;
    });
}
