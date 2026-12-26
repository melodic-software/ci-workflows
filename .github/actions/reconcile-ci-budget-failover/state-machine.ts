import { roundCurrency } from "./billing.ts";
import { assertSpilloverOnlyPatches, findTierById, getPrimaryTier } from "./policy.ts";
import {
  ALERT_CODES,
  ALERT_SEVERITIES,
  type BillingSummary,
  type CappedOverflowTier,
  type FailoverAlert,
  type FailoverDecision,
  type FailoverEvaluationInput,
  type FailoverMetrics,
  type FailoverPolicy,
  type ManualOverrideRequest,
  type OverflowBillingSnapshot,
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

function resolveTierIndex(policy: FailoverPolicy, tierId: string): number {
  const found = policy.tiers.findIndex((tier) => tier.id === tierId);
  return Math.max(found, 0);
}

function resolveCurrentTier(policy: FailoverPolicy, currentTierId: string): RunnerTier {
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
  overflowBilling?: OverflowBillingSnapshot | undefined,
): FailoverMetrics {
  const protectedReserveUsd = roundCurrency(
    (primaryTier.monthlyBudgetUsd * primaryTier.protectedReservePercent) / 100,
  );
  const overflowSpendUsd = overflowBilling?.ok ? overflowBilling.spendUsd : null;
  const hasRollingProjection =
    billingSummary?.rolling7DayProjected30DaySpendUsd !== undefined &&
    billingSummary.rolling7DayProjected30DaySpendUsd !== null;
  return Object.freeze({
    privateSpendUsd: billingSummary?.privateSpendUsd ?? null,
    utilizationPercent: billingSummary?.utilizationPercent ?? null,
    projected30DaySpendUsd: billingSummary?.projected30DaySpendUsd ?? null,
    ...(hasRollingProjection
      ? {
          rolling7DaySpendUsd: billingSummary.rolling7DaySpendUsd ?? null,
          rolling7DayWindowDays: billingSummary.rolling7DayWindowDays ?? null,
          rolling7DayProjected30DaySpendUsd: billingSummary.rolling7DayProjected30DaySpendUsd,
        }
      : {}),
    remainingBudgetUsd: billingSummary?.remainingBudgetUsd ?? null,
    protectedReserveUsd,
    overflowSpendUsd,
    utcDateIso: utcNow.toISOString(),
  });
}

interface TierEvaluationOutcome {
  readonly advance: boolean;
  readonly tripReason?: TransitionReason;
  readonly overflowMeterError?: boolean;
}

interface LadderResolution {
  readonly targetTier: RunnerTier;
  readonly targetIndex: number;
  readonly reason: TransitionReason;
  readonly failClosed: boolean;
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
): TierEvaluationOutcome {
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
    return {
      advance: true,
      tripReason: TRANSITION_REASONS.BUDGET_THRESHOLD_TRIPPED,
    };
  }
  return { advance: false };
}

function evaluateCappedOverflowTier(
  tier: CappedOverflowTier,
  overflowBilling: OverflowBillingSnapshot | undefined,
  enteringFromEarlierTier: boolean,
  alerts: FailoverAlert[],
): TierEvaluationOutcome {
  if (overflowBilling === undefined || (overflowBilling.ok && !overflowBilling.configured)) {
    alerts.push(
      Object.freeze({
        severity: ALERT_SEVERITIES.WARNING,
        code: ALERT_CODES.OVERFLOW_METER_UNCONFIGURED,
        message: `${tier.displayName} active without Layer 2 invoice meter token; Layer 1 provider-side hard cutoff ($${tier.monthlyBudgetCapUsd} cap) is assumed active and not verified via API.`,
      }),
    );
    return { advance: false };
  }

  if (!overflowBilling.ok) {
    if (enteringFromEarlierTier) {
      alerts.push(
        Object.freeze({
          severity: ALERT_SEVERITIES.CRITICAL,
          code: ALERT_CODES.OVERFLOW_METER_UNAVAILABLE,
          message: `Overflow meter error (${overflowBilling.errorCode}): ${overflowBilling.errorMessage} Refused entry into '${tier.id}' with unknown spend; advancing directly to pause to protect primary reserve.`,
        }),
      );
      return {
        advance: true,
        tripReason: TRANSITION_REASONS.FAIL_CLOSED_OVERFLOW_METER_ERROR,
      };
    }
    alerts.push(
      Object.freeze({
        severity: ALERT_SEVERITIES.WARNING,
        code: ALERT_CODES.OVERFLOW_METER_UNAVAILABLE,
        message: `Overflow meter error (${overflowBilling.errorCode}): ${overflowBilling.errorMessage} Holding '${tier.id}' (fail-closed; Layer 1 $${tier.monthlyBudgetCapUsd} provider hard cutoff is assumed active).`,
      }),
    );
    return { advance: false, overflowMeterError: true };
  }

  if (overflowBilling.spendUsd !== null && overflowBilling.spendUsd >= tier.tripUsd) {
    alerts.push(
      Object.freeze({
        severity: ALERT_SEVERITIES.WARNING,
        code: ALERT_CODES.OVERFLOW_CAP_TRIPPED,
        message: `${tier.displayName} reached $${overflowBilling.spendUsd} (trip >= $${tier.tripUsd} of $${tier.monthlyBudgetCapUsd} cap via ${overflowBilling.source}); moving non-secret roles to the next tier.`,
      }),
    );
    return {
      advance: true,
      tripReason: TRANSITION_REASONS.OVERFLOW_CAP_TRIPPED,
    };
  }

  return { advance: false };
}

interface TierEvaluationContext {
  readonly tier: RunnerTier;
  readonly summary: BillingSummary;
  readonly policy: FailoverPolicy;
  readonly overflowBilling: OverflowBillingSnapshot | undefined;
  readonly enteringFromEarlierTier: boolean;
  readonly alerts: FailoverAlert[];
}

function evaluateSingleTier({
  tier,
  summary,
  policy,
  overflowBilling,
  enteringFromEarlierTier,
  alerts,
}: TierEvaluationContext): TierEvaluationOutcome {
  switch (tier.kind) {
    case TIER_KINDS.PRIMARY_BUDGET:
      return evaluatePrimaryTier(tier, summary, policy, alerts);
    case TIER_KINDS.CAPPED_OVERFLOW:
      return evaluateCappedOverflowTier(tier, overflowBilling, enteringFromEarlierTier, alerts);
    case TIER_KINDS.PAUSE:
      alerts.push(
        Object.freeze({
          severity: ALERT_SEVERITIES.CRITICAL,
          code: ALERT_CODES.NON_SECRET_ROLES_PAUSED,
          message: `${tier.displayName} active: non-secret spillover roles paused while protected hosted roles remain untouched.`,
        }),
      );
      return { advance: false };
  }
}

interface StoppedResolutionContext {
  readonly tier: RunnerTier;
  readonly index: number;
  readonly startIndex: number;
  readonly outcome: TierEvaluationOutcome;
  readonly lastTripReason: TransitionReason;
  readonly alerts: readonly FailoverAlert[];
}

function buildStoppedResolution({
  tier,
  index,
  startIndex,
  outcome,
  lastTripReason,
  alerts,
}: StoppedResolutionContext): LadderResolution {
  if (index === startIndex && outcome.overflowMeterError) {
    return {
      targetTier: tier,
      targetIndex: index,
      reason: TRANSITION_REASONS.FAIL_CLOSED_OVERFLOW_METER_ERROR,
      failClosed: true,
      alerts,
    };
  }
  return {
    targetTier: tier,
    targetIndex: index,
    reason: index > startIndex ? lastTripReason : TRANSITION_REASONS.STEADY,
    failClosed: false,
    alerts,
  };
}

function resolveTierLadder(
  policy: FailoverPolicy,
  summary: BillingSummary,
  startIndex: number,
  overflowBilling: OverflowBillingSnapshot | undefined,
): LadderResolution {
  const alerts: FailoverAlert[] = [];

  if (startIndex > 0) {
    collectPrimaryHardAlert(getPrimaryTier(policy), summary, policy, alerts);
  }

  let lastTripReason: TransitionReason = TRANSITION_REASONS.BUDGET_THRESHOLD_TRIPPED;

  for (let index = startIndex; index < policy.tiers.length; index += 1) {
    const tier = policy.tiers[index];
    if (tier === undefined) {
      continue;
    }
    const outcome = evaluateSingleTier({
      tier,
      summary,
      policy,
      overflowBilling,
      enteringFromEarlierTier: index > startIndex,
      alerts,
    });
    if (!outcome.advance) {
      return buildStoppedResolution({
        tier,
        index,
        startIndex,
        outcome,
        lastTripReason,
        alerts,
      });
    }
    if (outcome.tripReason !== undefined) {
      lastTripReason = outcome.tripReason;
    }
  }

  const fallbackTier = policy.tiers.at(-1) ?? getPrimaryTier(policy);
  return {
    targetTier: fallbackTier,
    targetIndex: policy.tiers.length - 1,
    reason: lastTripReason,
    failClosed: false,
    alerts,
  };
}

function holdCurrentTier(
  currentTier: RunnerTier,
  metrics: FailoverMetrics,
  reason: TransitionReason,
  alert: Pick<FailoverAlert, "code" | "message">,
): FailoverDecision {
  return Object.freeze({
    previousTierId: currentTier.id,
    nextTierId: currentTier.id,
    nextTierDisplayName: currentTier.displayName,
    changed: false,
    overrideApplied: false,
    failClosed: true,
    reason,
    patches: Object.freeze([]),
    alerts: Object.freeze([Object.freeze({ severity: ALERT_SEVERITIES.CRITICAL, ...alert })]),
    metrics,
    hostedRolesUntouched: true,
  });
}

function evaluateManualOverride(
  input: FailoverEvaluationInput,
  override: ManualOverrideRequest,
  currentTier: RunnerTier,
  primaryTier: PrimaryBudgetTier,
): FailoverDecision {
  const billingSummary = input.billing.ok ? input.billing.summary : null;
  const metrics = buildMetrics(primaryTier, input.utcNow, billingSummary, input.overflowBilling);

  const targetTier = findTierById(input.policy, override.targetTierId);
  if (targetTier === undefined) {
    const validIds = input.policy.tiers.map((tier) => tier.id).join(", ");
    return holdCurrentTier(currentTier, metrics, TRANSITION_REASONS.FAIL_CLOSED_INVALID_OVERRIDE, {
      code: ALERT_CODES.INVALID_MANUAL_OVERRIDE,
      message: `Unknown target tier '${override.targetTierId}'; holding '${currentTier.id}'. Valid tiers: ${validIds}.`,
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

export function isFromEarlierUtcMonth(since: Date | undefined, utcNow: Date): boolean {
  return since !== undefined && utcMonthNumber(since) < utcMonthNumber(utcNow);
}

function evaluatePrimaryBillingError(
  input: FailoverEvaluationInput,
  billingError: { readonly errorCode: string; readonly errorMessage: string },
  currentTier: RunnerTier,
  primaryTier: PrimaryBudgetTier,
): FailoverDecision {
  const metrics = buildMetrics(primaryTier, input.utcNow, null, input.overflowBilling);
  const overflow = input.overflowBilling;
  const overflowTripped =
    currentTier.kind === TIER_KINDS.CAPPED_OVERFLOW &&
    Boolean(
      overflow?.ok &&
        overflow.configured &&
        overflow.spendUsd !== null &&
        overflow.spendUsd >= currentTier.tripUsd,
    );

  if (overflowTripped && currentTier.kind === TIER_KINDS.CAPPED_OVERFLOW && overflow?.ok) {
    const pauseTier = input.policy.tiers.at(-1) ?? primaryTier;
    const patches = buildSpilloverPatches(pauseTier, input.currentRoleValues);
    return Object.freeze({
      previousTierId: currentTier.id,
      nextTierId: pauseTier.id,
      nextTierDisplayName: pauseTier.displayName,
      changed: currentTier.id !== pauseTier.id || patches.length > 0,
      overrideApplied: false,
      failClosed: false,
      reason: TRANSITION_REASONS.OVERFLOW_CAP_TRIPPED,
      patches,
      alerts: Object.freeze([
        Object.freeze({
          severity: ALERT_SEVERITIES.CRITICAL,
          code: ALERT_CODES.BILLING_API_UNAVAILABLE,
          message: `Billing API error (${billingError.errorCode}): ${billingError.errorMessage}. Continuing overflow cap enforcement for '${currentTier.id}'.`,
        }),
        Object.freeze({
          severity: ALERT_SEVERITIES.WARNING,
          code: ALERT_CODES.OVERFLOW_CAP_TRIPPED,
          message: `${currentTier.displayName} reached $${overflow.spendUsd} (trip >= $${currentTier.tripUsd} of $${currentTier.monthlyBudgetCapUsd} cap via ${overflow.source}); moving non-secret roles to the next tier.`,
        }),
        Object.freeze({
          severity: ALERT_SEVERITIES.CRITICAL,
          code: ALERT_CODES.NON_SECRET_ROLES_PAUSED,
          message: `${pauseTier.displayName} active: non-secret spillover roles paused while protected hosted roles remain untouched.`,
        }),
      ]),
      metrics,
      hostedRolesUntouched: true,
    });
  }

  return holdCurrentTier(currentTier, metrics, TRANSITION_REASONS.FAIL_CLOSED_BILLING_ERROR, {
    code: ALERT_CODES.BILLING_API_UNAVAILABLE,
    message: `Billing API error (${billingError.errorCode}): ${billingError.errorMessage}. Holding current tier '${currentTier.id}' (fail-closed; no escalation).`,
  });
}

export function evaluateFailoverTransition(input: FailoverEvaluationInput): FailoverDecision {
  const primaryTier = getPrimaryTier(input.policy);
  const currentTier = resolveCurrentTier(input.policy, input.currentTierId);

  if (input.manualOverride !== undefined) {
    return evaluateManualOverride(input, input.manualOverride, currentTier, primaryTier);
  }

  if (!input.billing.ok) {
    return evaluatePrimaryBillingError(input, input.billing, currentTier, primaryTier);
  }

  const summary = input.billing.summary;
  const metrics = buildMetrics(primaryTier, input.utcNow, summary, input.overflowBilling);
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

  const ladder = resolveTierLadder(input.policy, summary, currentIndex, input.overflowBilling);

  if (ladder.failClosed) {
    return Object.freeze({
      previousTierId: currentTier.id,
      nextTierId: currentTier.id,
      nextTierDisplayName: currentTier.displayName,
      changed: false,
      overrideApplied: false,
      failClosed: true,
      reason: ladder.reason,
      patches: Object.freeze([]),
      alerts: Object.freeze(ladder.alerts),
      metrics,
      hostedRolesUntouched: true,
    });
  }

  const patches = buildSpilloverPatches(ladder.targetTier, input.currentRoleValues);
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
