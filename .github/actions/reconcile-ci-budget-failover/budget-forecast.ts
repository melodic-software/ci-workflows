import { computeElapsedDaysInMonth, extrapolateMonthlySpend } from "./billing.ts";
import { getPrimaryTier } from "./policy.ts";
import type { BillingSnapshot, FailoverPolicy } from "./types.ts";

const FEW_ELAPSED_DAYS = 3;

export interface BudgetForecast {
  readonly sentence: string;
  readonly warning: string | undefined;
}

export function projectMonthSpend(spendUsd: number, utcNow: Date): number {
  const daysInMonth = new Date(
    Date.UTC(utcNow.getUTCFullYear(), utcNow.getUTCMonth() + 1, 0),
  ).getUTCDate();
  return extrapolateMonthlySpend(spendUsd, computeElapsedDaysInMonth(utcNow), daysInMonth);
}

function describeIncludedAmountEnd(
  spendUsd: number,
  includedUsd: number,
  isAboveIncludedAmount: boolean,
  utcNow: Date,
): string {
  if (spendUsd >= includedUsd) {
    return "the amount is already used up";
  }
  if (!isAboveIncludedAmount) {
    return "at the present pace the amount lasts the month";
  }
  const dayOfMonth = Math.ceil((includedUsd * computeElapsedDaysInMonth(utcNow)) / spendUsd);
  const usedUpOn = new Date(Date.UTC(utcNow.getUTCFullYear(), utcNow.getUTCMonth(), dayOfMonth));
  return `at the present pace the amount is used up on ${usedUpOn.toISOString().slice(0, 10)}`;
}

export function forecastIncludedAmount(
  billing: BillingSnapshot,
  policy: FailoverPolicy,
  utcNow: Date,
): BudgetForecast {
  const includedUsd = getPrimaryTier(policy).monthlyBudgetUsd;
  const included = `the included $${includedUsd.toFixed(2)}`;
  if (!billing.ok) {
    return {
      sentence: `No billing data: it is unknown whether ${included} lasts the month.`,
      warning: undefined,
    };
  }
  const { privateSpendUsd, isSimulated } = billing.summary;
  const projectedUsd = projectMonthSpend(privateSpendUsd, utcNow);
  const isAboveIncludedAmount = projectedUsd > includedUsd;
  const subject = `${isSimulated ? "Simulated" : "Projected"} month ${utcNow.toISOString().slice(0, 7)}`;
  const share = `${((projectedUsd / includedUsd) * 100).toFixed(2)}%`;
  const end = describeIncludedAmountEnd(
    privateSpendUsd,
    includedUsd,
    isAboveIncludedAmount,
    utcNow,
  );
  const elapsedDays = computeElapsedDaysInMonth(utcNow);
  const caveat =
    elapsedDays <= FEW_ELAPSED_DAYS
      ? ` The pace is based on few days (day ${elapsedDays} of the month).`
      : "";
  const sentence = `${subject}: ${share} of ${included}; ${end}.${caveat}`;
  return { sentence, warning: isAboveIncludedAmount ? sentence : undefined };
}
