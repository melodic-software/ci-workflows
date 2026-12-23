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
  type FreeMinutesTier,
  type PaidMeteredTier,
  type PrimaryBudgetTier,
  type RoleVariablePatch,
  type RunnerTier,
  SPILLOVER_ROLE_VARIABLES,
  type SpilloverRoleVariable,
  TIER_KINDS,
  type TierUsageCounter,
  TRANSITION_REASONS,
  type TransitionReason,
} from "./types.ts";

const FIRST_DAY_OF_MONTH = 1;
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

function resolvePaidTierSpendUsd(
  tier: PaidMeteredTier,
  usage: TierUsageCounter | undefined,
): number {
  if (
    usage?.spendUsd !== undefined &&
    Number.isFinite(usage.spendUsd) &&
    usage.spendUsd >= 0
  ) {
    return roundMetric(usage.spendUsd);
  }
  const minutes =
    usage?.minutesUsed !== undefined &&
    Number.isFinite(usage.minutesUsed) &&
    usage.minutesUsed > 0
      ? usage.minutesUsed
      : 0;
  return roundMetric(minutes * tier.ratePerMinuteUsd);
}

function resolveFreeTierMinutesUsed(
  usage: TierUsageCounter | undefined,
): number {
  if (
    usage?.minutesUsed !== undefined &&
    Number.isFinite(usage.minutesUsed) &&
    usage.minutesUsed > 0
  ) {
    return usage.minutesUsed;
  }
  return 0;
}

interface LadderResolution {
  readonly targetTier: RunnerTier;
  readonly targetIndex: number;
  readonly reason: TransitionReason;
  readonly alerts: readonly FailoverAlert[];
}

function evaluatePrimaryTier(
  tier: PrimaryBudgetTier,
  summary: BillingSummary,
  policy: FailoverPolicy,
  alerts: FailoverAlert[],
): { readonly tripped: boolean } {
  const { min, max } = policy.billingLagNoticeHours;
  if (summary.utilizationPercent >= tier.hardAlertPercent) {
    alerts.push(
      Object.freeze({
        severity: ALERT_SEVERITIES.CRITICAL,
        code: ALERT_CODES.PRIMARY_BUDGET_HARD_ALERT,
        message: `${tier.displayName} reached ${summary.utilizationPercent}% of $${tier.monthlyBudgetUsd} budget (hard alert >= ${tier.hardAlertPercent}%, lag window ${min}-${max}h, ${tier.protectedReservePercent}% reserve protected).`,
      }),
    );
  }
  const tripped = summary.utilizationPercent >= tier.tripPercent;
  if (tripped) {
    alerts.push(
      Object.freeze({
        severity: ALERT_SEVERITIES.WARNING,
        code: ALERT_CODES.PRIMARY_BUDGET_TRIPPED,
        message: `${tier.displayName} reached ${summary.utilizationPercent}% (trip >= ${tier.tripPercent}%, lag window ${min}-${max}h); spilling non-secret roles to overflow tiers.`,
      }),
    );
  }
  return { tripped };
}

function evaluateFreeTier(
  tier: FreeMinutesTier,
  usage: TierUsageCounter | undefined,
  alerts: FailoverAlert[],
): { readonly tripped: boolean } {
  const minutesUsed = resolveFreeTierMinutesUsed(usage);
  const tripped = minutesUsed >= tier.tripMinutes;
  if (tripped) {
    alerts.push(
      Object.freeze({
        severity: ALERT_SEVERITIES.WARNING,
        code: ALERT_CODES.FREE_TIER_TRIPPED,
        message: `${tier.displayName} reached ${minutesUsed}m of ${tier.freeMinutesCap}m free quota (trip >= ${tier.tripMinutes}m); advancing to next tier.`,
      }),
    );
  }
  return { tripped };
}

function evaluatePaidTier(
  tier: PaidMeteredTier,
  usage: TierUsageCounter | undefined,
  alerts: FailoverAlert[],
): { readonly tripped: boolean } {
  const spendUsd = resolvePaidTierSpendUsd(tier, usage);
  if (spendUsd >= tier.hardStopUsd) {
    alerts.push(
      Object.freeze({
        severity: ALERT_SEVERITIES.CRITICAL,
        code: ALERT_CODES.PAID_TIER_HARD_STOP,
        message: `${tier.displayName} reached $${spendUsd} (hard stop >= $${tier.hardStopUsd}); pausing non-secret spillover roles.`,
      }),
    );
    return { tripped: true };
  }
  if (spendUsd >= tier.softAlertUsd) {
    alerts.push(
      Object.freeze({
        severity: ALERT_SEVERITIES.WARNING,
        code: ALERT_CODES.PAID_TIER_SOFT_ALERT,
        message: `${tier.displayName} spend reached $${spendUsd} (soft alert >= $${tier.softAlertUsd}, hard stop $${tier.hardStopUsd}).`,
      }),
    );
  }
  return { tripped: false };
}

interface SingleTierStepResult {
  readonly tripped: boolean;
  readonly tripReason?: TransitionReason;
}

function evaluateSingleTier(
  tier: RunnerTier,
  summary: BillingSummary,
  policy: FailoverPolicy,
  tierUsage: Readonly<Record<string, TierUsageCounter>>,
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
  if (tier.kind === TIER_KINDS.FREE_MINUTES) {
    const { tripped } = evaluateFreeTier(tier, tierUsage[tier.id], alerts);
    return tripped
      ? { tripped: true, tripReason: TRANSITION_REASONS.FREE_QUOTA_TRIPPED }
      : { tripped: false };
  }
  if (tier.kind === TIER_KINDS.PAID_METERED) {
    const { tripped } = evaluatePaidTier(tier, tierUsage[tier.id], alerts);
    return tripped
      ? { tripped: true, tripReason: TRANSITION_REASONS.PAID_HARD_STOP_TRIPPED }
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
  tierUsage: Readonly<Record<string, TierUsageCounter>>,
): LadderResolution {
  const alerts: FailoverAlert[] = [];
  let lastTripReason: TransitionReason = TRANSITION_REASONS.STEADY;

  for (let index = 0; index < policy.tiers.length; index += 1) {
    const tier = policy.tiers[index];
    if (tier === undefined) {
      continue;
    }
    const step = evaluateSingleTier(tier, summary, policy, tierUsage, alerts);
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

function isUtcMonthResetDay(utcNow: Date): boolean {
  return utcNow.getUTCDate() === FIRST_DAY_OF_MONTH;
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
    isUtcMonthResetDay(input.utcNow) &&
    summary.utilizationPercent < primaryTier.tripPercent
  ) {
    const patches = buildSpilloverPatches(primaryTier, input.currentRoleValues);
    const didReset = currentTier.id !== primaryTier.id || patches.length > 0;
    const alerts: FailoverAlert[] = didReset
      ? [
          Object.freeze({
            severity: ALERT_SEVERITIES.INFO,
            code: ALERT_CODES.MONTHLY_UTC_RESET_APPLIED,
            message: `UTC day 1 monthly reset restored primary tier '${primaryTier.id}' from '${currentTier.id}'.`,
          }),
        ]
      : [];
    return Object.freeze({
      previousTierId: currentTier.id,
      nextTierId: primaryTier.id,
      nextTierDisplayName: primaryTier.displayName,
      changed: didReset,
      overrideApplied: false,
      failClosed: false,
      reason: didReset
        ? TRANSITION_REASONS.MONTHLY_UTC_RESET
        : TRANSITION_REASONS.STEADY,
      patches,
      alerts: Object.freeze(alerts),
      metrics,
      hostedRolesUntouched: true,
    });
  }

  const ladder = resolveTierLadder(input.policy, summary, input.tierUsage);

  if (ladder.targetIndex < currentIndex) {
    const patches = buildSpilloverPatches(currentTier, input.currentRoleValues);
    return Object.freeze({
      previousTierId: currentTier.id,
      nextTierId: currentTier.id,
      nextTierDisplayName: currentTier.displayName,
      changed: patches.length > 0,
      overrideApplied: false,
      failClosed: false,
      reason: TRANSITION_REASONS.HELD_MID_MONTH_MONOTONIC,
      patches,
      alerts: Object.freeze(ladder.alerts),
      metrics,
      hostedRolesUntouched: true,
    });
  }

  const patches = buildSpilloverPatches(
    ladder.targetTier,
    input.currentRoleValues,
  );
  const changed = currentTier.id !== ladder.targetTier.id || patches.length > 0;
  const finalReason =
    currentTier.id === ladder.targetTier.id &&
    ladder.reason === TRANSITION_REASONS.STEADY
      ? TRANSITION_REASONS.STEADY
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
