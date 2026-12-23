import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  aggregatePrivateActionsBilling,
  buildSimulatedBillingSummary,
  UnresolvedRepositoryVisibilityError,
} from "./billing.ts";
import {
  createGitHubBudgetClient,
  type GitHubBudgetClient,
} from "./github-client.ts";
import { getPrimaryTier, loadFailoverPolicy } from "./policy.ts";
import { planFreshEventRequeues } from "./requeue.ts";
import { evaluateFailoverTransition } from "./state-machine.ts";
import {
  renderFailoverStepSummary,
  serializeGitHubOutputs,
} from "./summary.ts";
import type {
  BillingSnapshot,
  CasualtyRunCandidate,
  FailoverDecision,
  FailoverPolicy,
  ManualOverrideRequest,
  RequeuePlan,
  SpilloverRoleVariable,
} from "./types.ts";

export interface CliRunOptions {
  readonly dryRun: boolean;
  readonly policyPath?: string;
  readonly simulatedSpendUsd?: number;
  readonly targetTierId?: string;
  readonly overrideReason?: string;
  readonly enterprise?: string;
  readonly organization?: string;
  readonly token?: string;
  readonly apiBaseUrl?: string;
  readonly currentTierId?: string;
  readonly currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>;
  readonly requeueCandidates: readonly CasualtyRunCandidate[];
  readonly priorRequeueCounts: Readonly<Record<string, number>>;
  readonly repositoryVisibilityByName?: Readonly<Record<string, string>>;
  readonly utcNow: Date;
}

export interface CliExecutionResult {
  readonly exitCode: number;
  readonly dryRun: boolean;
  readonly decision: FailoverDecision;
  readonly requeuePlan: RequeuePlan;
  readonly appliedPatchCount: number;
  readonly dispatchedRequeueCount: number;
  readonly summaryMarkdown: string;
  readonly outputsText: string;
}

function parseBooleanFlag(
  raw: string | undefined,
  defaultValue: boolean,
): boolean {
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new Error(`Invalid boolean value '${raw}'`);
}

function parseOptionalNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number(raw.trim());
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
  if (raw === undefined || raw.trim() === "") {
    return new Date();
  }
  const parsed = new Date(raw.trim());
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

export function parseCliOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CliRunOptions {
  const dryRun = parseBooleanFlag(env.DRY_RUN, true);
  const policyPath = trimOptional(env.POLICY_PATH);
  const simulatedSpendUsd = parseOptionalNumber(env.SIMULATED_SPEND);
  const targetTierId = trimOptional(env.TARGET_TIER);
  const overrideReason = trimOptional(env.OVERRIDE_REASON);
  const enterprise = trimOptional(env.ENTERPRISE_SLUG);
  const organization = trimOptional(env.ORGANIZATION_NAME);
  const token = trimOptional(env.FAILOVER_TOKEN ?? env.GITHUB_TOKEN);
  const apiBaseUrl = trimOptional(env.GITHUB_API_URL);
  const currentTierId = trimOptional(env.CURRENT_TIER_ID);
  const currentRoleValues = parseOptionalJson<
    Partial<Record<SpilloverRoleVariable, string>>
  >(env.CURRENT_ROLE_VALUES_JSON, {});
  const requeueCandidates = parseOptionalJson<CasualtyRunCandidate[]>(
    env.REQUEUE_CANDIDATES_JSON,
    [],
  );
  const priorRequeueCounts = parseOptionalJson<Record<string, number>>(
    env.PRIOR_REQUEUE_COUNTS_JSON,
    {},
  );
  const repositoryVisibilityByName = env.REPO_VISIBILITY_JSON
    ? parseOptionalJson<Record<string, string>>(env.REPO_VISIBILITY_JSON, {})
    : undefined;
  const utcNow = parseUtcDate(env.UTC_NOW);

  return {
    dryRun,
    ...(policyPath !== undefined ? { policyPath } : {}),
    ...(simulatedSpendUsd !== undefined ? { simulatedSpendUsd } : {}),
    ...(targetTierId !== undefined ? { targetTierId } : {}),
    ...(overrideReason !== undefined ? { overrideReason } : {}),
    ...(enterprise !== undefined ? { enterprise } : {}),
    ...(organization !== undefined ? { organization } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
    ...(currentTierId !== undefined ? { currentTierId } : {}),
    currentRoleValues,
    requeueCandidates,
    priorRequeueCounts,
    ...(repositoryVisibilityByName !== undefined
      ? { repositoryVisibilityByName }
      : {}),
    utcNow,
  };
}

async function resolveVisibilityLookup(
  options: CliRunOptions,
  client: GitHubBudgetClient,
): Promise<Readonly<Record<string, string>> | undefined> {
  if (options.repositoryVisibilityByName !== undefined) {
    return options.repositoryVisibilityByName;
  }
  if (options.organization === undefined) {
    return undefined;
  }
  return client.listOrgRepositoryVisibility(options.organization);
}

function classifyBillingFetchError(error: unknown): {
  readonly errorCode: string;
  readonly errorMessage: string;
} {
  if (error instanceof UnresolvedRepositoryVisibilityError) {
    return {
      errorCode: "unknown-repository-visibility",
      errorMessage: error.message,
    };
  }
  const status =
    typeof (error as { status?: unknown })?.status === "number"
      ? `http-${String((error as { status: number }).status)}`
      : "billing-fetch-error";
  const message = error instanceof Error ? error.message : String(error);
  return { errorCode: status, errorMessage: message };
}

async function resolveBillingSnapshot(
  options: CliRunOptions,
  policy: FailoverPolicy,
  client: GitHubBudgetClient | undefined,
): Promise<BillingSnapshot> {
  if (options.simulatedSpendUsd !== undefined) {
    return {
      ok: true,
      summary: buildSimulatedBillingSummary(
        options.simulatedSpendUsd,
        policy,
        options.utcNow,
      ),
    };
  }

  if (client === undefined || options.enterprise === undefined) {
    return {
      ok: false,
      errorCode: "missing-billing-credentials",
      errorMessage:
        "Enterprise slug and billing token are required when simulated-spend is unset.",
    };
  }

  try {
    const payload = await client.fetchEnterpriseActionsUsage(
      options.enterprise,
      options.utcNow,
    );
    const repositoryVisibilityByName = await resolveVisibilityLookup(
      options,
      client,
    );
    const summary = aggregatePrivateActionsBilling(payload, {
      policy,
      utcNow: options.utcNow,
      ...(repositoryVisibilityByName !== undefined
        ? { repositoryVisibilityByName }
        : {}),
    });
    return { ok: true, summary };
  } catch (error) {
    const classified = classifyBillingFetchError(error);
    return { ok: false, ...classified };
  }
}

type RunnerStateResolution =
  | {
      readonly ok: true;
      readonly currentTierId: string;
      readonly currentTierSince?: Date | undefined;
      readonly currentRoleValues: Partial<
        Record<SpilloverRoleVariable, string>
      >;
    }
  | {
      readonly ok: false;
      readonly currentTierId: string;
      readonly currentRoleValues: Partial<
        Record<SpilloverRoleVariable, string>
      >;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

function resolveBudgetClient(
  options: CliRunOptions,
  clientOverride?: GitHubBudgetClient,
): GitHubBudgetClient | undefined {
  if (clientOverride !== undefined) {
    return clientOverride;
  }
  if (options.token === undefined) {
    return undefined;
  }
  return createGitHubBudgetClient({
    token: options.token,
    ...(options.apiBaseUrl !== undefined
      ? { apiBaseUrl: options.apiBaseUrl }
      : {}),
  });
}

async function resolveCurrentRunnerState(
  options: CliRunOptions,
  primaryTierId: string,
  client: GitHubBudgetClient | undefined,
): Promise<RunnerStateResolution> {
  const defaultState = {
    currentTierId: options.currentTierId ?? primaryTierId,
    currentRoleValues: options.currentRoleValues,
  };
  const shouldReadLiveOrgState =
    client !== undefined &&
    options.organization !== undefined &&
    options.simulatedSpendUsd === undefined;
  if (!shouldReadLiveOrgState || options.organization === undefined) {
    return { ok: true, ...defaultState };
  }
  try {
    const liveState = await client.readOrgRunnerState(options.organization);
    return {
      ok: true,
      currentTierId:
        options.currentTierId ?? liveState.activeTierId ?? primaryTierId,
      currentTierSince:
        options.currentTierId === undefined
          ? liveState.activeTierSince
          : undefined,
      currentRoleValues: {
        ...liveState.roleValues,
        ...options.currentRoleValues,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      ...defaultState,
      errorCode: "org-state-unavailable",
      errorMessage: `Failed to read live organization runner state: ${message}`,
    };
  }
}

function buildManualOverride(
  options: CliRunOptions,
): ManualOverrideRequest | undefined {
  if (options.targetTierId === undefined) {
    return undefined;
  }
  return {
    targetTierId: options.targetTierId,
    ...(options.overrideReason !== undefined
      ? { reason: options.overrideReason }
      : {}),
  };
}

async function applyLiveEffects(params: {
  readonly effectiveDryRun: boolean;
  readonly decision: FailoverDecision;
  readonly requeuePlan: RequeuePlan;
  readonly organization: string | undefined;
  readonly client: GitHubBudgetClient | undefined;
}): Promise<{
  readonly appliedPatchCount: number;
  readonly dispatchedRequeueCount: number;
}> {
  const { effectiveDryRun, decision, requeuePlan, organization, client } =
    params;
  if (effectiveDryRun || decision.failClosed || client === undefined) {
    return { appliedPatchCount: 0, dispatchedRequeueCount: 0 };
  }
  let appliedPatchCount = 0;
  if (organization !== undefined && decision.changed) {
    appliedPatchCount = await client.applySpilloverPatches(
      organization,
      decision.patches,
      decision.nextTierId,
    );
  }
  let dispatchedRequeueCount = 0;
  for (const dispatch of requeuePlan.dispatches) {
    await client.dispatchFreshWorkflow(dispatch);
    dispatchedRequeueCount += 1;
  }
  return { appliedPatchCount, dispatchedRequeueCount };
}

export async function runFailoverCli(
  options: CliRunOptions,
  clientOverride?: GitHubBudgetClient,
): Promise<CliExecutionResult> {
  const policy = loadFailoverPolicy(options.policyPath);
  const primaryTier = getPrimaryTier(policy);
  const client = resolveBudgetClient(options, clientOverride);
  const runnerState = await resolveCurrentRunnerState(
    options,
    primaryTier.id,
    client,
  );

  const isSimulatedWithoutOverride =
    options.simulatedSpendUsd !== undefined &&
    options.targetTierId === undefined;
  const effectiveDryRun = options.dryRun || isSimulatedWithoutOverride;

  const billing: BillingSnapshot = runnerState.ok
    ? await resolveBillingSnapshot(options, policy, client)
    : {
        ok: false,
        errorCode: runnerState.errorCode,
        errorMessage: runnerState.errorMessage,
      };
  const manualOverride = buildManualOverride(options);

  const decision = evaluateFailoverTransition({
    policy,
    currentTierId: runnerState.currentTierId,
    currentTierSince: runnerState.ok ? runnerState.currentTierSince : undefined,
    currentRoleValues: runnerState.currentRoleValues,
    utcNow: options.utcNow,
    billing,
    ...(manualOverride !== undefined ? { manualOverride } : {}),
  });

  const requeuePlan = planFreshEventRequeues(options.requeueCandidates, {
    maxRequeuesPerRunKey: policy.maxRequeuesPerRunKey,
    priorRequeueCounts: options.priorRequeueCounts,
  });

  const { appliedPatchCount, dispatchedRequeueCount } = await applyLiveEffects({
    effectiveDryRun,
    decision,
    requeuePlan,
    organization: options.organization,
    client,
  });

  const summaryContext = {
    decision,
    requeuePlan,
    dryRun: effectiveDryRun,
    appliedPatchCount,
    dispatchedRequeueCount,
  };
  const summaryMarkdown = renderFailoverStepSummary(summaryContext);
  const outputsText = serializeGitHubOutputs(summaryContext);

  return {
    exitCode: 0,
    dryRun: effectiveDryRun,
    decision,
    requeuePlan,
    appliedPatchCount,
    dispatchedRequeueCount,
    summaryMarkdown,
    outputsText,
  };
}

export async function main(
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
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

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `::error::reconcile-ci-budget-failover: ${message}\n`,
      );
      process.exitCode = 1;
    });
}
