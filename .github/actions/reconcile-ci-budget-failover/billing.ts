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

export class UnresolvedRepositoryVisibilityError extends Error {
  readonly repositories: readonly string[];

  constructor(repositories: readonly string[]) {
    super(
      `Unable to resolve repository visibility for Actions usage rows: ${repositories.join(", ")}`,
    );
    this.name = "UnresolvedRepositoryVisibilityError";
    this.repositories = Object.freeze([...repositories]);
  }
}

export interface BillingAggregationOptions {
  readonly policy: FailoverPolicy;
  readonly utcNow: Date;
  readonly repositoryVisibilityByName?: Readonly<Record<string, string>>;
}

type RowVisibilityClass = "private" | "public" | "unknown";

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

function buildNormalizedVisibilityMap(
  visibilityLookup?: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  const normalized = new Map<string, string>();
  if (visibilityLookup === undefined) {
    return normalized;
  }
  for (const [name, visibility] of Object.entries(visibilityLookup)) {
    const trimmedName = name.trim().toLowerCase();
    const trimmedVisibility = visibility.trim().toLowerCase();
    if (trimmedName.length > 0 && trimmedVisibility.length > 0) {
      normalized.set(trimmedName, trimmedVisibility);
    }
  }
  return normalized;
}

function resolveRepositoryVisibility(
  item: EnterpriseUsageItem,
  normalizedLookup: ReadonlyMap<string, string>,
): string | undefined {
  if (typeof item.isPrivate === "boolean") {
    return item.isPrivate ? VISIBILITY_PRIVATE : VISIBILITY_PUBLIC;
  }
  const explicit = item.repositoryVisibility ?? item.visibility;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return explicit.trim().toLowerCase();
  }
  const repoName = item.repositoryName?.trim().toLowerCase();
  if (!repoName) {
    return undefined;
  }
  const direct = normalizedLookup.get(repoName);
  if (direct !== undefined) {
    return direct;
  }
  const orgName = item.organizationName?.trim().toLowerCase();
  return orgName ? normalizedLookup.get(`${orgName}/${repoName}`) : undefined;
}

function classifyRepositoryVisibility(
  item: EnterpriseUsageItem,
  normalizedLookup: ReadonlyMap<string, string>,
): RowVisibilityClass {
  const visibility = resolveRepositoryVisibility(item, normalizedLookup);
  if (visibility === VISIBILITY_PUBLIC) {
    return "public";
  }
  if (visibility === VISIBILITY_PRIVATE || visibility === VISIBILITY_INTERNAL) {
    return "private";
  }
  return "unknown";
}

function extractRowConsumedBudgetUsd(item: EnterpriseUsageItem): number {
  if (
    typeof item.grossAmount === "number" &&
    Number.isFinite(item.grossAmount)
  ) {
    return Math.max(0, item.grossAmount);
  }
  const hasUnitPricing =
    typeof item.quantity === "number" &&
    Number.isFinite(item.quantity) &&
    typeof item.pricePerUnit === "number" &&
    Number.isFinite(item.pricePerUnit);
  if (hasUnitPricing) {
    return Math.max(0, (item.quantity ?? 0) * (item.pricePerUnit ?? 0));
  }
  if (typeof item.netAmount === "number" && Number.isFinite(item.netAmount)) {
    return Math.max(0, item.netAmount);
  }
  return 0;
}

function extractRowNetOverageUsd(item: EnterpriseUsageItem): number {
  if (typeof item.netAmount === "number" && Number.isFinite(item.netAmount)) {
    return Math.max(0, item.netAmount);
  }
  return 0;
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
  const normalizedLookup = buildNormalizedVisibilityMap(
    options.repositoryVisibilityByName,
  );
  const spendByRepository: Record<string, number> = {};
  const unresolvedRepos = new Set<string>();

  let privateSpendUsd = 0;
  let privateNetOverageUsd = 0;
  let privateMinutes = 0;
  let privateRowCount = 0;
  let publicExcludedRowCount = 0;
  let nonActionsExcludedRowCount = 0;

  for (const item of items) {
    if (!isActionsProduct(item)) {
      nonActionsExcludedRowCount += 1;
      continue;
    }
    const visibilityClass = classifyRepositoryVisibility(
      item,
      normalizedLookup,
    );
    if (visibilityClass === "public") {
      publicExcludedRowCount += 1;
      continue;
    }
    if (visibilityClass === "unknown") {
      unresolvedRepos.add(
        item.repositoryName?.trim() || "(missing-repository)",
      );
      continue;
    }
    const rowSpend = extractRowConsumedBudgetUsd(item);
    privateSpendUsd += rowSpend;
    privateNetOverageUsd += extractRowNetOverageUsd(item);
    privateMinutes += extractRowMinutes(item);
    privateRowCount += 1;

    const repoKey = item.repositoryName?.trim() || "unknown-private-repo";
    spendByRepository[repoKey] = roundCurrency(
      (spendByRepository[repoKey] ?? 0) + rowSpend,
    );
  }

  if (unresolvedRepos.size > 0) {
    throw new UnresolvedRepositoryVisibilityError([...unresolvedRepos].sort());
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
    privateNetOverageUsd: roundCurrency(privateNetOverageUsd),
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
    privateNetOverageUsd: roundCurrency(
      Math.max(0, normalizedSpend - primaryTier.monthlyBudgetUsd),
    ),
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
