import { getPrimaryTier } from "./policy.ts";
import type {
  BillingSummary,
  EnterpriseUsageItem,
  FailoverPolicy,
} from "./types.ts";

const ACTIONS_PRODUCT = "actions";
const VISIBILITY_PUBLIC = "public";
const VISIBILITY_PRIVATE = "private";
const VISIBILITY_INTERNAL = "internal";
const MINUTES_UNIT_PATTERN = /^minutes?$/iu;
const CURRENCY_PRECISION = 10_000;

export interface BillingAggregationOptions {
  readonly policy: FailoverPolicy;
  readonly utcNow: Date;
  readonly repositoryVisibilityByName?: Readonly<Record<string, string>>;
}

function roundCurrency(value: number): number {
  return Math.round(value * CURRENCY_PRECISION) / CURRENCY_PRECISION;
}

function extractUsageItems(payload: unknown): readonly EnterpriseUsageItem[] {
  if (Array.isArray(payload)) {
    return payload as EnterpriseUsageItem[];
  }
  if (
    payload !== null &&
    typeof payload === "object" &&
    "usageItems" in payload &&
    Array.isArray((payload as { usageItems?: unknown }).usageItems)
  ) {
    return (payload as { usageItems: EnterpriseUsageItem[] }).usageItems;
  }
  throw new Error(
    "enterprise billing usage payload must be an array or an object with a usageItems array",
  );
}

function isActionsProduct(item: EnterpriseUsageItem): boolean {
  const product = String(item.product ?? "")
    .trim()
    .toLowerCase();
  return product === ACTIONS_PRODUCT;
}

function resolveRepositoryVisibility(
  item: EnterpriseUsageItem,
  visibilityLookup?: Readonly<Record<string, string>>,
): string | undefined {
  if (typeof item.isPrivate === "boolean") {
    return item.isPrivate ? VISIBILITY_PRIVATE : VISIBILITY_PUBLIC;
  }
  const explicit = item.repositoryVisibility ?? item.visibility;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return explicit.trim().toLowerCase();
  }
  const repoName = item.repositoryName?.trim();
  if (repoName && visibilityLookup) {
    const mapped = visibilityLookup[repoName];
    if (typeof mapped === "string" && mapped.trim().length > 0) {
      return mapped.trim().toLowerCase();
    }
  }
  return undefined;
}

function isPrivateRepositoryRow(
  item: EnterpriseUsageItem,
  visibilityLookup?: Readonly<Record<string, string>>,
): boolean {
  const visibility = resolveRepositoryVisibility(item, visibilityLookup);
  if (visibility === VISIBILITY_PUBLIC) {
    return false;
  }
  if (visibility === VISIBILITY_PRIVATE || visibility === VISIBILITY_INTERNAL) {
    return true;
  }
  return false;
}

function extractRowSpendUsd(item: EnterpriseUsageItem): number {
  if (typeof item.netAmount === "number" && Number.isFinite(item.netAmount)) {
    return Math.max(0, item.netAmount);
  }
  const hasGross =
    typeof item.grossAmount === "number" && Number.isFinite(item.grossAmount);
  if (hasGross) {
    const discount =
      typeof item.discountAmount === "number" &&
      Number.isFinite(item.discountAmount)
        ? item.discountAmount
        : 0;
    return Math.max(0, (item.grossAmount ?? 0) - discount);
  }
  const quantity =
    typeof item.quantity === "number" && Number.isFinite(item.quantity)
      ? item.quantity
      : 0;
  const unitPrice =
    typeof item.pricePerUnit === "number" && Number.isFinite(item.pricePerUnit)
      ? item.pricePerUnit
      : 0;
  return Math.max(0, quantity * unitPrice);
}

function extractRowMinutes(item: EnterpriseUsageItem): number {
  const quantity =
    typeof item.quantity === "number" && Number.isFinite(item.quantity)
      ? Math.max(0, item.quantity)
      : 0;
  const unit = String(item.unitType ?? "").trim();
  if (unit.length === 0 || MINUTES_UNIT_PATTERN.test(unit)) {
    return quantity;
  }
  return 0;
}

export function computeElapsedDaysInMonth(utcNow: Date): number {
  const dayOfMonth = utcNow.getUTCDate();
  return Math.max(1, dayOfMonth);
}

export function extrapolateMonthlySpend(
  spendUsd: number,
  elapsedDaysInMonth: number,
  extrapolationDays: number,
): number {
  const safeDays = Math.max(1, elapsedDaysInMonth);
  return roundCurrency((spendUsd / safeDays) * extrapolationDays);
}

export function aggregatePrivateActionsBilling(
  payload: unknown,
  options: BillingAggregationOptions,
): BillingSummary {
  const items = extractUsageItems(payload);
  const primaryTier = getPrimaryTier(options.policy);
  const spendByRepository: Record<string, number> = {};

  let privateSpendUsd = 0;
  let privateMinutes = 0;
  let privateRowCount = 0;
  let publicExcludedRowCount = 0;
  let nonActionsExcludedRowCount = 0;

  for (const item of items) {
    if (!isActionsProduct(item)) {
      nonActionsExcludedRowCount += 1;
      continue;
    }
    if (!isPrivateRepositoryRow(item, options.repositoryVisibilityByName)) {
      publicExcludedRowCount += 1;
      continue;
    }
    const rowSpend = extractRowSpendUsd(item);
    const rowMinutes = extractRowMinutes(item);
    privateSpendUsd += rowSpend;
    privateMinutes += rowMinutes;
    privateRowCount += 1;

    const repoKey = item.repositoryName?.trim() || "unknown-private-repo";
    spendByRepository[repoKey] = roundCurrency(
      (spendByRepository[repoKey] ?? 0) + rowSpend,
    );
  }

  const normalizedSpend = roundCurrency(privateSpendUsd);
  const elapsedDaysInMonth = computeElapsedDaysInMonth(options.utcNow);
  const utilizationPercent = roundCurrency(
    (normalizedSpend / primaryTier.monthlyBudgetUsd) * 100,
  );
  const remainingBudgetUsd = roundCurrency(
    Math.max(0, primaryTier.monthlyBudgetUsd - normalizedSpend),
  );
  const projected30DaySpendUsd = extrapolateMonthlySpend(
    normalizedSpend,
    elapsedDaysInMonth,
    options.policy.extrapolationDays,
  );

  return Object.freeze({
    privateSpendUsd: normalizedSpend,
    privateMinutes: roundCurrency(privateMinutes),
    privateRowCount,
    publicExcludedRowCount,
    nonActionsExcludedRowCount,
    utilizationPercent,
    remainingBudgetUsd,
    projected30DaySpendUsd,
    elapsedDaysInMonth,
    spendByRepository: Object.freeze(spendByRepository),
    isSimulated: false,
  });
}

export function buildSimulatedBillingSummary(
  simulatedSpendUsd: number,
  policy: FailoverPolicy,
  utcNow: Date,
): BillingSummary {
  if (!Number.isFinite(simulatedSpendUsd) || simulatedSpendUsd < 0) {
    throw new Error("simulated spend must be a finite number >= 0");
  }
  const primaryTier = getPrimaryTier(policy);
  const normalizedSpend = roundCurrency(simulatedSpendUsd);
  const elapsedDaysInMonth = computeElapsedDaysInMonth(utcNow);
  return Object.freeze({
    privateSpendUsd: normalizedSpend,
    privateMinutes: 0,
    privateRowCount: 0,
    publicExcludedRowCount: 0,
    nonActionsExcludedRowCount: 0,
    utilizationPercent: roundCurrency(
      (normalizedSpend / primaryTier.monthlyBudgetUsd) * 100,
    ),
    remainingBudgetUsd: roundCurrency(
      Math.max(0, primaryTier.monthlyBudgetUsd - normalizedSpend),
    ),
    projected30DaySpendUsd: extrapolateMonthlySpend(
      normalizedSpend,
      elapsedDaysInMonth,
      policy.extrapolationDays,
    ),
    elapsedDaysInMonth,
    spendByRepository: Object.freeze({}),
    isSimulated: true,
  });
}
