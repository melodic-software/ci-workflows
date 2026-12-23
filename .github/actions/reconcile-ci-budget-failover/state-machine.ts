import {
  assertSpilloverOnlyPatches,
  findTierById,
  getPrimaryTier,
} from "./policy.ts";
import {
  ALERT_CODES,
  ALERT_SEVERITIES,
  type BillingSummary,
  type FailoverAlert,
  type FailoverDecision,
  type FailoverEvaluationInput,
  type FailoverMetrics,
  type FailoverPolicy,
  type PrimaryBudgetTier,
  type RoleVariablePatch,
  type RunnerTier,
  SPILLOVER_ROLE_VARIABLES,
  type SpilloverRoleVariable,
  TIER_KINDS,
  TRANSITION_REASONS,
  type TransitionReason,
} from "./types.ts";

const MONTHS_PER_YEAR = 12;
const CURRENCY_PRECISION = 10_000;

function roundMetric(value: number): number {
  return Math.round(value * CURRENCY_PRECISION) / CURRENCY_PRECISION;
}

function resolveTierIndex(policy: FailoverPolicy, tierId: string): number {
  const found = policy.tiers.findIndex((tier) => tier.id === tierId);
  return Math.max(found, 0);
}

function resolveCurrentTier(
  policy: FailoverPolicy,
  currentTierId: string,
): RunnerTier {
  return findTierById(policy, currentTierId) ?? getPrimaryTier(policy);
}

function buildSpilloverPatches(
  targetTier: RunnerTier,
  currentRoleValues: Partial<Record<SpilloverRoleVariable, string>>,
): readonly RoleVariablePatch[] {
  const patches: RoleVariablePatch[] = [];
  for (const variable of SPILLOVER_ROLE_VARIABLES) {
    const previousValue = currentRoleValues[variable] ?? "";
    const nextValue = targetTier.roleTargets[variable];
    if (previousValue !== nextValue) {
      patches.push(
        Object.freeze({
          variable,
          previousValue,
          nextValue,
        }),
      );
    }
  }
  assertSpilloverOnlyPatches(patches);
  return Object.freeze(patches);
}

function buildMetrics(
  primaryTier: PrimaryBudgetTier,
  utcNow: Date,
  billingSummary: BillingSummary | null,
): FailoverMetrics {
  const protectedReserveUsd = roundMetric(
    (primaryTier.monthlyBudgetUsd * primaryTier.protectedReservePercent) / 100,
  );
  return Object.freeze({
    privateSpendUsd: billingSummary ? billingSummary.privateSpendUsd : null,
    utilizationPercent: billingSummary
      ? billingSummary.utilizationPercent
      : null,
    projected30DaySpendUsd: billingSummary
      ? billingSummary.projected30DaySpendUsd
      : null,
    remainingBudgetUsd: billingSummary
      ? billingSummary.remainingBudgetUsd
      : null,
    protectedReserveUsd,
    utcDateIso: utcNow.toISOString(),
  });
}

interface LadderResolution {
  readonly targetTier: RunnerTier;
  readonly targetIndex: number;
  readonly reason: TransitionReason;
  readonly alerts: readonly FailoverAlert[];
}

function collectPrimaryHardAlert(
  tier: PrimaryBudgetTier,
  summary: BillingSummary,
  policy: FailoverPolicy,
  alerts: FailoverAlert[],
): void {
  if (summary.utilizationPercent < tier.hardAlertPercent) {
    return;
  }
  const { min, max } = policy.billingLagNoticeHours;
  alerts.push(
    Object.freeze({
      severity: ALERT_SEVERITIES.CRITICAL,
      code: ALERT_CODES.PRIMARY_BUDGET_HARD_ALERT,
      message: `${tier.displayName} reached ${summary.utilizationPercent}% of $${tier.monthlyBudgetUsd} budget (hard alert >= ${tier.hardAlertPercent}%, lag window ${min}-${max}h, ${tier.protectedReservePercent}% reserve protected).`,
    }),
  );
}

function evaluatePrimaryTier(
  tier: PrimaryBudgetTier,
  summary: BillingSummary,
  policy: FailoverPolicy,
  alerts: FailoverAlert[],
): { readonly tripped: boolean } {
  const { min, max } = policy.billingLagNoticeHours;
  collectPrimaryHardAlert(tier, summary, policy, alerts);
  const tripped = summary.utilizationPercent >= tier.tripPercent;
  if (tripped) {
    alerts.push(
      Object.freeze({
        severity: ALERT_SEVERITIES.WARNING,
        code: ALERT_CODES.PRIMARY_BUDGET_TRIPPED,
        message: `${tier.displayName} reached ${summary.utilizationPercent}% (trip >= ${tier.tripPercent}%, lag window ${min}-${max}h); moving non-secret roles to the next tier.`,
      }),
    );
  }
  return { tripped };
}

interface SingleTierStepResult {
  readonly tripped: boolean;
  readonly tripReason?: TransitionReason;
}

function evaluateSingleTier(
  tier: RunnerTier,
  summary: BillingSummary,
  policy: FailoverPolicy,
  alerts: FailoverAlert[],
): SingleTierStepResult {
  if (tier.kind === TIER_KINDS.PRIMARY_BUDGET) {
    const { tripped } = evaluatePrimaryTier(tier, summary, policy, alerts);
    return tripped
      ? {
          tripped: true,
          tripReason: TRANSITION_REASONS.BUDGET_THRESHOLD_TRIPPED,
        }
      : { tripped: false };
  }
  alerts.push(
    Object.freeze({
      severity: ALERT_SEVERITIES.CRITICAL,
      code: ALERT_CODES.NON_SECRET_ROLES_PAUSED,
      message: `${tier.displayName} active: non-secret spillover roles paused while protected hosted roles remain untouched.`,
    }),
  );
  return { tripped: false };
}

function resolveTierLadder(
  policy: FailoverPolicy,
  summary: BillingSummary,
  startIndex: number,
): LadderResolution {
  const alerts: FailoverAlert[] = [];
  let lastTripReason: TransitionReason = TRANSITION_REASONS.STEADY;

  if (startIndex > 0) {
    collectPrimaryHardAlert(getPrimaryTier(policy), summary, policy, alerts);
  }

  for (let index = startIndex; index < policy.tiers.length; index += 1) {
    const tier = policy.tiers[index];
    if (tier === undefined) {
      continue;
    }
    const step = evaluateSingleTier(tier, summary, policy, alerts);
    if (!step.tripped) {
      return {
        targetTier: tier,
        targetIndex: index,
        reason: lastTripReason,
        alerts,
      };
    }
    if (step.tripReason !== undefined) {
      lastTripReason = step.tripReason;
    }
  }

  const fallbackTier = policy.tiers.at(-1) ?? getPrimaryTier(policy);
  return {
    targetTier: fallbackTier,
    targetIndex: policy.tiers.length - 1,
    reason: lastTripReason,
    alerts,
  };
}

function evaluateManualOverride(
  input: FailoverEvaluationInput,
  currentTier: RunnerTier,
  primaryTier: PrimaryBudgetTier,
): FailoverDecision {
  const override = input.manualOverride;
  const billingSummary = input.billing.ok ? input.billing.summary : null;
  const metrics = buildMetrics(primaryTier, input.utcNow, billingSummary);

  if (override === undefined) {
    throw new Error("manual override evaluation requires manualOverride");
  }

  const targetTier = findTierById(input.policy, override.targetTierId);
  if (targetTier === undefined) {
    const validIds = input.policy.tiers.map((tier) => tier.id).join(", ");
    return Object.freeze({
      previousTierId: currentTier.id,
      nextTierId: currentTier.id,
      nextTierDisplayName: currentTier.displayName,
      changed: false,
      overrideApplied: false,
      failClosed: true,
      reason: TRANSITION_REASONS.FAIL_CLOSED_INVALID_OVERRIDE,
      patches: Object.freeze([]),
      alerts: Object.freeze([
        Object.freeze({
          severity: ALERT_SEVERITIES.CRITICAL,
          code: ALERT_CODES.INVALID_MANUAL_OVERRIDE,
          message: `Unknown target tier '${override.targetTierId}'; holding '${currentTier.id}'. Valid tiers: ${validIds}.`,
        }),
      ]),
      metrics,
      hostedRolesUntouched: true,
    });
  }

  const patches = buildSpilloverPatches(targetTier, input.currentRoleValues);
  const reasonSuffix = override.reason ? ` (${override.reason})` : "";
  return Object.freeze({
    previousTierId: currentTier.id,
    nextTierId: targetTier.id,
    nextTierDisplayName: targetTier.displayName,
    changed: currentTier.id !== targetTier.id || patches.length > 0,
    overrideApplied: true,
    failClosed: false,
    reason: TRANSITION_REASONS.MANUAL_OVERRIDE,
    patches,
    alerts: Object.freeze([
      Object.freeze({
        severity: ALERT_SEVERITIES.INFO,
        code: ALERT_CODES.MANUAL_OVERRIDE_APPLIED,
        message: `Manual override applied: '${currentTier.id}' -> '${targetTier.id}'${reasonSuffix}.`,
      }),
    ]),
    metrics,
    hostedRolesUntouched: true,
  });
}

function utcMonthNumber(date: Date): number {
  return date.getUTCFullYear() * MONTHS_PER_YEAR + date.getUTCMonth();
}

function isFromEarlierUtcMonth(since: Date | undefined, utcNow: Date): boolean {
  return since !== undefined && utcMonthNumber(since) < utcMonthNumber(utcNow);
}

export function evaluateFailoverTransition(
  input: FailoverEvaluationInput,
): FailoverDecision {
  const primaryTier = getPrimaryTier(input.policy);
  const currentTier = resolveCurrentTier(input.policy, input.currentTierId);

  if (input.manualOverride !== undefined) {
    return evaluateManualOverride(input, currentTier, primaryTier);
  }

  if (!input.billing.ok) {
    return Object.freeze({
      previousTierId: currentTier.id,
      nextTierId: currentTier.id,
      nextTierDisplayName: currentTier.displayName,
      changed: false,
      overrideApplied: false,
      failClosed: true,
      reason: TRANSITION_REASONS.FAIL_CLOSED_BILLING_ERROR,
      patches: Object.freeze([]),
      alerts: Object.freeze([
        Object.freeze({
          severity: ALERT_SEVERITIES.CRITICAL,
          code: ALERT_CODES.BILLING_API_UNAVAILABLE,
          message: `Billing API error (${input.billing.errorCode}): ${input.billing.errorMessage}. Holding current tier '${currentTier.id}' (fail-closed; no escalation).`,
        }),
      ]),
      metrics: buildMetrics(primaryTier, input.utcNow, null),
      hostedRolesUntouched: true,
    });
  }

  const summary = input.billing.summary;
  const metrics = buildMetrics(primaryTier, input.utcNow, summary);
  const currentIndex = resolveTierIndex(input.policy, currentTier.id);

  if (
    currentIndex > 0 &&
    isFromEarlierUtcMonth(input.currentTierSince, input.utcNow) &&
    summary.utilizationPercent < primaryTier.tripPercent
  ) {
    return Object.freeze({
      previousTierId: currentTier.id,
      nextTierId: primaryTier.id,
      nextTierDisplayName: primaryTier.displayName,
      changed: true,
      overrideApplied: false,
      failClosed: false,
      reason: TRANSITION_REASONS.MONTHLY_UTC_RESET,
      patches: buildSpilloverPatches(primaryTier, input.currentRoleValues),
      alerts: Object.freeze([
        Object.freeze({
          severity: ALERT_SEVERITIES.INFO,
          code: ALERT_CODES.MONTHLY_UTC_RESET_APPLIED,
          message: `New UTC month: restored primary tier '${primaryTier.id}' from '${currentTier.id}'.`,
        }),
      ]),
      metrics,
      hostedRolesUntouched: true,
    });
  }

  const ladder = resolveTierLadder(input.policy, summary, currentIndex);

  const patches = buildSpilloverPatches(
    ladder.targetTier,
    input.currentRoleValues,
  );
  const changed = currentTier.id !== ladder.targetTier.id || patches.length > 0;
  const heldMonotonicOnPrimaryDip =
    currentIndex > 0 &&
    ladder.targetIndex === currentIndex &&
    summary.utilizationPercent < primaryTier.tripPercent;
  const finalReason = heldMonotonicOnPrimaryDip
    ? TRANSITION_REASONS.HELD_MID_MONTH_MONOTONIC
    : ladder.reason;

  return Object.freeze({
    previousTierId: currentTier.id,
    nextTierId: ladder.targetTier.id,
    nextTierDisplayName: ladder.targetTier.displayName,
    changed,
    overrideApplied: false,
    failClosed: false,
    reason: finalReason,
    patches,
    alerts: Object.freeze(ladder.alerts),
    metrics,
    hostedRolesUntouched: true,
  });
}
