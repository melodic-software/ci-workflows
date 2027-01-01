export const POLICY_SCHEMA_VERSION = 1;

export const SPILLOVER_ROLE_VARIABLES = [
  "RUNNER_ROLE_LIGHT",
  "RUNNER_ROLE_BUILD",
  "RUNNER_ROLE_AGENT",
] as const;

export type SpilloverRoleVariable = (typeof SPILLOVER_ROLE_VARIABLES)[number];

export const PROTECTED_HOSTED_ROLE_VARIABLES = [
  "RUNNER_ROLE_HOSTED_LIGHT",
  "RUNNER_ROLE_HOSTED_BUILD",
] as const;

export type ProtectedHostedRoleVariable = (typeof PROTECTED_HOSTED_ROLE_VARIABLES)[number];

export const PROTECTED_HOSTED_ROLE_PREFIX = "RUNNER_ROLE_HOSTED_";

export const ACTIVE_TIER_VARIABLE = "CI_BUDGET_ACTIVE_TIER";

export const WORKFLOWS_SWITCH_VARIABLE = "WORKFLOWS_DISABLED";

export type WorkflowsSwitchChange = "turn-on" | "turn-off" | "keep";

export const TIER_KINDS = {
  PRIMARY_BUDGET: "primary-budget",
  CAPPED_OVERFLOW: "capped-overflow",
  PAUSE: "pause",
} as const;

export const REPOSITORY_ROUTING_STRATEGIES = {
  PREFER_OVERFLOW: "prefer-overflow",
  PIN_TIER: "pin-tier",
  INHERIT_ORG: "inherit-org",
} as const;

export type RepositoryRoutingStrategy =
  (typeof REPOSITORY_ROUTING_STRATEGIES)[keyof typeof REPOSITORY_ROUTING_STRATEGIES];

export interface RepositoryRoutingOverride {
  readonly repository: string;
  readonly strategy: RepositoryRoutingStrategy;
  readonly tierId?: string | undefined;
  readonly reason: string;
}

export interface RepositoryOverrideDecision {
  readonly repository: string;
  readonly strategy: RepositoryRoutingStrategy;
  readonly reason: string;
  readonly previousTierId: string;
  readonly nextTierId: string;
  readonly changed: boolean;
  readonly failClosed: boolean;
  readonly workflowsSwitch?: WorkflowsSwitchChange | undefined;
  readonly patches: readonly RoleVariablePatch[];
  readonly appliedPatchCount: number;
  readonly cleanedVariables?: readonly string[] | undefined;
  readonly errorMessage?: string | undefined;
}

export const OVERFLOW_TRUST_BOUNDARIES = [
  "untrusted-spillover",
  "soc2-ephemeral-vm-spillover",
] as const;

export type OverflowTrustBoundary = (typeof OVERFLOW_TRUST_BOUNDARIES)[number];

export const OVERFLOW_METER_ADAPTERS = ["ubicloud-invoice", "none"] as const;

export type OverflowMeterAdapter = (typeof OVERFLOW_METER_ADAPTERS)[number];

export const TRANSITION_REASONS = {
  STEADY: "steady",
  BUDGET_THRESHOLD_TRIPPED: "budget-threshold-tripped",
  OVERFLOW_CAP_TRIPPED: "overflow-cap-tripped",
  MONTHLY_UTC_RESET: "monthly-utc-reset",
  MANUAL_OVERRIDE: "manual-override",
  FAIL_CLOSED_BILLING_ERROR: "fail-closed-billing-error",
  FAIL_CLOSED_OVERFLOW_METER_ERROR: "fail-closed-overflow-meter-error",
  FAIL_CLOSED_INVALID_OVERRIDE: "fail-closed-invalid-override",
  HELD_MID_MONTH_MONOTONIC: "held-mid-month-monotonic",
} as const;

export type TransitionReason = (typeof TRANSITION_REASONS)[keyof typeof TRANSITION_REASONS];

export const ALERT_SEVERITIES = { INFO: "info", WARNING: "warning", CRITICAL: "critical" } as const;

type AlertSeverity = (typeof ALERT_SEVERITIES)[keyof typeof ALERT_SEVERITIES];

export const ALERT_CODES = {
  BILLING_API_UNAVAILABLE: "billing-api-unavailable",
  REPOSITORY_VISIBILITY_UNRESOLVED: "repository-visibility-unresolved",
  INVALID_MANUAL_OVERRIDE: "invalid-manual-override",
  PRIMARY_BUDGET_TRIPPED: "primary-budget-tripped",
  PRIMARY_BUDGET_HARD_ALERT: "primary-budget-hard-alert",
  OVERFLOW_CAP_TRIPPED: "overflow-cap-tripped",
  OVERFLOW_METER_UNCONFIGURED: "overflow-meter-unconfigured",
  OVERFLOW_METER_UNAVAILABLE: "overflow-meter-unavailable",
  NON_SECRET_ROLES_PAUSED: "non-secret-roles-paused",
  WORKFLOWS_ALREADY_DISABLED: "workflows-already-disabled",
  WORKFLOWS_ENABLED_AGAIN: "workflows-enabled-again",
  MANUAL_OVERRIDE_APPLIED: "manual-override-applied",
  MONTHLY_UTC_RESET_APPLIED: "monthly-utc-reset-applied",
} as const;

type AlertCode = (typeof ALERT_CODES)[keyof typeof ALERT_CODES];

export const REQUEUE_METHOD = "workflow_dispatch" as const;

export const REQUEUE_SKIP_REASONS = {
  NOT_FAILURE: "not-failure",
  STEPS_EXECUTED: "steps-executed",
  NOT_SPENDING_LIMIT_CAUSE: "not-spending-limit-cause",
  MISSING_DISPATCH_TARGET: "missing-dispatch-target",
  MAX_REQUEUES_REACHED: "max-requeues-reached",
} as const;

type RequeueSkipReason = (typeof REQUEUE_SKIP_REASONS)[keyof typeof REQUEUE_SKIP_REASONS];

export type SpilloverRoleTargets = Readonly<Record<SpilloverRoleVariable, string>>;

interface BaseTierDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly roleTargets: SpilloverRoleTargets;
}

export interface PrimaryBudgetTier extends BaseTierDefinition {
  readonly kind: typeof TIER_KINDS.PRIMARY_BUDGET;
  readonly monthlyBudgetUsd: number;
  readonly tripPercent: number;
  readonly hardAlertPercent: number;
  readonly protectedReservePercent: number;
}

export interface CappedOverflowTier extends BaseTierDefinition {
  readonly kind: typeof TIER_KINDS.CAPPED_OVERFLOW;
  readonly meterAdapter: OverflowMeterAdapter;
  readonly monthlyBudgetCapUsd: number;
  readonly tripUsd: number;
  readonly providerHardCutoffRequired: true;
  readonly trustBoundary: OverflowTrustBoundary;
}

export interface PauseTier extends BaseTierDefinition {
  readonly kind: typeof TIER_KINDS.PAUSE;
}

export type RunnerTier = PrimaryBudgetTier | CappedOverflowTier | PauseTier;

interface BillingLagWindow {
  readonly min: number;
  readonly max: number;
}

type PolicySource = "default" | "external";

export interface PolicyProvenance {
  readonly source: PolicySource;
  readonly policyPath: string;
  readonly sha256: string;
}

export interface LoadedFailoverPolicy {
  readonly policy: FailoverPolicy;
  readonly provenance: PolicyProvenance;
}

export interface FailoverPolicy {
  readonly schemaVersion: typeof POLICY_SCHEMA_VERSION;
  readonly billingLagNoticeHours: BillingLagWindow;
  readonly extrapolationDays: number;
  readonly maxRequeuesPerRunKey: number;
  readonly protectedRoles: readonly ProtectedHostedRoleVariable[];
  readonly spilloverRoles: readonly SpilloverRoleVariable[];
  readonly tiers: readonly RunnerTier[];
  readonly repositoryOverrides: readonly RepositoryRoutingOverride[];
}

export interface EnterpriseUsageItem {
  readonly date?: string;
  readonly product?: string;
  readonly sku?: string;
  readonly quantity?: number;
  readonly unitType?: string;
  readonly pricePerUnit?: number;
  readonly grossAmount?: number;
  readonly discountAmount?: number;
  readonly netAmount?: number;
  readonly organizationName?: string;
  readonly repositoryName?: string;
  readonly repositoryVisibility?: string;
  readonly visibility?: string;
  readonly isPrivate?: boolean;
}

export interface DatedSpend {
  readonly dayIndex: number;
  readonly spendUsd: number;
}

export interface BillingSummary {
  readonly privateSpendUsd: number;
  readonly privateNetOverageUsd: number;
  readonly privateMinutes: number;
  readonly privateRowCount: number;
  readonly publicExcludedRowCount: number;
  readonly nonActionsExcludedRowCount: number;
  readonly utilizationPercent: number;
  readonly remainingBudgetUsd: number;
  readonly projected30DaySpendUsd: number;
  readonly elapsedDaysInMonth: number;
  readonly rolling7DaySpendUsd?: number | null;
  readonly rolling7DayWindowDays?: number | null;
  readonly rolling7DayProjected30DaySpendUsd?: number | null;
  readonly spendByRepository: Readonly<Record<string, number>>;
  readonly datedSpend: readonly DatedSpend[];
  readonly unresolvedRepositories: readonly string[];
  readonly isSimulated: boolean;
}

export type BillingSnapshot =
  | { readonly ok: true; readonly summary: BillingSummary }
  | { readonly ok: false; readonly errorCode: string; readonly errorMessage: string };

export type OverflowBillingSnapshot =
  | {
      readonly ok: true;
      readonly configured: boolean;
      readonly spendUsd: number | null;
      readonly source: string;
    }
  | { readonly ok: false; readonly errorCode: string; readonly errorMessage: string };

export interface ManualOverrideRequest {
  readonly targetTierId: string;
  readonly reason?: string | undefined;
}

export interface FailoverEvaluationInput {
  readonly policy: FailoverPolicy;
  readonly currentTierId: string;
  readonly currentTierSince?: Date | undefined;
  readonly currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>;
  readonly utcNow: Date;
  readonly billing: BillingSnapshot;
  readonly overflowBilling?: OverflowBillingSnapshot | undefined;
  readonly manualOverride?: ManualOverrideRequest | undefined;
}

export interface RoleVariablePatch {
  readonly variable: SpilloverRoleVariable;
  readonly previousValue: string;
  readonly nextValue: string;
}

export interface FailoverAlert {
  readonly severity: AlertSeverity;
  readonly code: AlertCode;
  readonly message: string;
}

export interface FailoverMetrics {
  readonly privateSpendUsd: number | null;
  readonly utilizationPercent: number | null;
  readonly projected30DaySpendUsd: number | null;
  readonly rolling7DaySpendUsd?: number | null;
  readonly rolling7DayWindowDays?: number | null;
  readonly rolling7DayProjected30DaySpendUsd?: number | null;
  readonly remainingBudgetUsd: number | null;
  readonly protectedReserveUsd: number;
  readonly overflowSpendUsd: number | null;
  readonly utcDateIso: string;
}

export interface FailoverDecision {
  readonly workflowsSwitch?: WorkflowsSwitchChange | undefined;
  readonly previousTierId: string;
  readonly nextTierId: string;
  readonly nextTierDisplayName: string;
  readonly changed: boolean;
  readonly overrideApplied: boolean;
  readonly failClosed: boolean;
  readonly reason: TransitionReason;
  readonly patches: readonly RoleVariablePatch[];
  readonly alerts: readonly FailoverAlert[];
  readonly metrics: FailoverMetrics;
  readonly hostedRolesUntouched: true;
}

export interface CasualtyJobSnapshot {
  readonly id?: number;
  readonly name: string;
  readonly conclusion: string | null;
  readonly stepsCount: number;
  readonly annotations: readonly string[];
}

export interface CasualtyRunCandidate {
  readonly repo: string;
  readonly workflowId: string | number;
  readonly runId: number;
  readonly headSha: string;
  readonly headBranch: string;
  readonly conclusion: string | null;
  readonly supportsWorkflowDispatch: boolean;
  readonly jobs: readonly CasualtyJobSnapshot[];
}

export interface PlannedWorkflowDispatch {
  readonly key: string;
  readonly method: typeof REQUEUE_METHOD;
  readonly repo: string;
  readonly workflowId: string | number;
  readonly ref: string;
  readonly headSha: string;
  readonly sourceRunId: number;
  readonly matchedAnnotation: string;
}

export interface SkippedCasualty {
  readonly key: string;
  readonly repo: string;
  readonly workflowId: string | number;
  readonly sourceRunId: number;
  readonly reason: RequeueSkipReason;
}

export interface RequeuePlan {
  readonly maxRequeuesPerRunKey: number;
  readonly dispatches: readonly PlannedWorkflowDispatch[];
  readonly skipped: readonly SkippedCasualty[];
}
