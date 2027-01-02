import process from "node:process";

import {
  type ActionOptionSpec,
  loadOptionsOverlay,
  mergeActionOptions,
} from "#scripts/merge-action-options";

import type { WorkflowDispatcher } from "./github-client.ts";
import type { OverflowBudgetMeter, PrimaryBudgetMeter } from "./meters.ts";
import { PolicyValidationError } from "./policy.ts";
import { resolveCallingRepositoryVisibility } from "./repository-routing.ts";
import type {
  CasualtyRunCandidate,
  FailoverDecision,
  ManualOverrideRequest,
  PolicyProvenance,
  RepositoryOverrideDecision,
  RequeuePlan,
  SpilloverRoleVariable,
} from "./types.ts";
import type { VariableStore } from "./variable-store.ts";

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
  readonly budgetWarning?: string | undefined;
  readonly summaryMarkdown: string;
  readonly outputsText: string;
}

function trimOptional(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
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

  const token = trimOptional(env.FAILOVER_TOKEN) ?? trimOptional(env.GITHUB_TOKEN);
  const repositoryVisibilityByName = merged.REPO_VISIBILITY_JSON
    ? parseOptionalJson<Record<string, string>>(merged.REPO_VISIBILITY_JSON, {})
    : undefined;
  const callingRepository = trimOptional(env.GITHUB_REPOSITORY);

  return {
    dryRun: parseBooleanFlag(merged.DRY_RUN, true),
    policyPath: parseOptionalPolicyPath(merged.POLICY_PATH),
    simulatedSpendUsd: parseOptionalNumber(merged.SIMULATED_SPEND),
    simulatedOverflowSpendUsd: parseOptionalNumber(merged.SIMULATED_OVERFLOW_SPEND),
    targetTierId: trimOptional(merged.TARGET_TIER),
    overrideReason: trimOptional(merged.OVERRIDE_REASON),
    enterprise: trimOptional(merged.ENTERPRISE_SLUG),
    organization: trimOptional(merged.ORGANIZATION_NAME),
    targetRepo: trimOptional(merged.TARGET_REPO),
    cleanupCanary: parseBooleanFlag(merged.CLEANUP_CANARY, false),
    token,
    billingToken: trimOptional(env.BILLING_TOKEN) ?? token,
    overflowMeterToken: trimOptional(env.OVERFLOW_METER_TOKEN),
    repoOverrideToken: trimOptional(env.REPO_OVERRIDE_TOKEN),
    overflowMeterProjectId: trimOptional(merged.OVERFLOW_METER_PROJECT_ID),
    apiBaseUrl: trimOptional(merged.GITHUB_API_URL),
    overflowApiBaseUrl: trimOptional(merged.OVERFLOW_API_URL),
    currentTierId: trimOptional(merged.CURRENT_TIER_ID),
    currentRoleValues: parseOptionalJson<Partial<Record<SpilloverRoleVariable, string>>>(
      merged.CURRENT_ROLE_VALUES_JSON,
      {},
    ),
    requeueCandidates: parseOptionalJson<CasualtyRunCandidate[]>(
      merged.REQUEUE_CANDIDATES_JSON,
      [],
    ),
    priorRequeueCounts: parseOptionalJson<Record<string, number>>(
      merged.PRIOR_REQUEUE_COUNTS_JSON,
      {},
    ),
    repositoryVisibilityByName,
    callingRepository,
    callingRepositoryVisibility: resolveCallingRepositoryVisibility({
      callingRepository,
      envVisibility: env.REPOSITORY_VISIBILITY,
      eventPath: env.GITHUB_EVENT_PATH,
      repositoryVisibilityByName,
    }),
    isGitHubActions: trimOptional(env.GITHUB_ACTIONS)?.toLowerCase() === "true",
    utcNow: parseUtcDate(merged.UTC_NOW),
  };
}

export function buildManualOverride(options: CliRunOptions): ManualOverrideRequest | undefined {
  if (options.targetTierId === undefined) {
    return undefined;
  }
  return { targetTierId: options.targetTierId, reason: options.overrideReason };
}

export function computeEffectiveDryRun(options: CliRunOptions): boolean {
  const hasSimulation =
    options.simulatedSpendUsd !== undefined || options.simulatedOverflowSpendUsd !== undefined;
  const isOrgSimulation = options.targetRepo === undefined && hasSimulation;
  return options.dryRun || isOrgSimulation;
}
