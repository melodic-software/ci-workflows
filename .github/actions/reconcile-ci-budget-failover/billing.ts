import { compareCodeUnits } from "#automation-core/types";

import { getPrimaryTier } from "./policy.ts";
import {
  ALERT_CODES,
  ALERT_SEVERITIES,
  type BillingSnapshot,
  type BillingSummary,
  type EnterpriseUsageItem,
  type FailoverDecision,
  type FailoverPolicy,
  type PrimaryBudgetTier,
} from "./types.ts";

const ACTIONS_PRODUCT = "actions";
const VISIBILITY_PUBLIC = "public";
const VISIBILITY_PRIVATE = "private";
const VISIBILITY_INTERNAL = "internal";
const MINUTES_UNIT_PATTERN = /^minutes?$/iu;
const CURRENCY_PRECISION = 10_000;
const ROLLING_WINDOW_MAX_DAYS = 7;
const MS_PER_UTC_DAY = 86_400_000;
const UTC_DATE_PREFIX_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/u;

export class RepositoryVisibilityLookupMissingError extends Error {
  constructor() {
    super("No repository list is available to tell private Actions usage from public usage.");
    this.name = "RepositoryVisibilityLookupMissingError";
  }
}

export interface BillingAggregationOptions {
  readonly policy: FailoverPolicy;
  readonly utcNow: Date;
  readonly repositoryVisibilityByName?: Readonly<Record<string, string>> | undefined;
}

type RowVisibilityClass = "private" | "public" | "unknown";

export function roundCurrency(value: number): number {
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
  if (typeof item.grossAmount === "number" && Number.isFinite(item.grossAmount)) {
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
  return extractRowNetOverageUsd(item);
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

interface DatedPrivateSpendRow {
  readonly dayIndex: number;
  readonly spendUsd: number;
}

interface RollingSpendWindow {
  readonly rolling7DaySpendUsd: number | null;
  readonly rolling7DayWindowDays: number | null;
  readonly rolling7DayProjected30DaySpendUsd: number | null;
}

function utcDateToDayIndex(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / MS_PER_UTC_DAY);
}

function parseUtcDayIndex(rawDate: string | undefined): number | null {
  if (typeof rawDate !== "string") {
    return null;
  }
  const match = UTC_DATE_PREFIX_PATTERN.exec(rawDate.trim());
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }
  return utcDateToDayIndex(year, month, day);
}

function computeRollingSpendWindow(
  datedRows: readonly DatedPrivateSpendRow[],
  extrapolationDays: number,
  utcNow: Date,
): RollingSpendWindow {
  const todayIndex = utcDateToDayIndex(
    utcNow.getUTCFullYear(),
    utcNow.getUTCMonth() + 1,
    utcNow.getUTCDate(),
  );
  let earliestDayIndex = Number.POSITIVE_INFINITY;
  const eligibleRows: DatedPrivateSpendRow[] = [];
  for (const row of datedRows) {
    if (row.dayIndex <= todayIndex) {
      eligibleRows.push(row);
      if (row.dayIndex < earliestDayIndex) {
        earliestDayIndex = row.dayIndex;
      }
    }
  }
  if (eligibleRows.length === 0) {
    return {
      rolling7DaySpendUsd: null,
      rolling7DayWindowDays: null,
      rolling7DayProjected30DaySpendUsd: null,
    };
  }
  const observedSpanDays = todayIndex - earliestDayIndex + 1;
  const windowDays = Math.min(ROLLING_WINDOW_MAX_DAYS, Math.max(1, observedSpanDays));
  const windowStartIndex = todayIndex - (windowDays - 1);
  let windowSpend = 0;
  for (const row of eligibleRows) {
    if (row.dayIndex >= windowStartIndex) {
      windowSpend += row.spendUsd;
    }
  }
  const rolling7DaySpendUsd = roundCurrency(windowSpend);
  return {
    rolling7DaySpendUsd,
    rolling7DayWindowDays: windowDays,
    rolling7DayProjected30DaySpendUsd: extrapolateMonthlySpend(
      rolling7DaySpendUsd,
      windowDays,
      extrapolationDays,
    ),
  };
}

function deriveBudgetFigures(
  spendUsd: number,
  { monthlyBudgetUsd }: PrimaryBudgetTier,
  { extrapolationDays }: FailoverPolicy,
  utcNow: Date,
) {
  const privateSpendUsd = roundCurrency(spendUsd);
  const elapsedDaysInMonth = computeElapsedDaysInMonth(utcNow);
  return {
    privateSpendUsd,
    utilizationPercent: roundCurrency((privateSpendUsd / monthlyBudgetUsd) * 100),
    remainingBudgetUsd: roundCurrency(Math.max(0, monthlyBudgetUsd - privateSpendUsd)),
    projected30DaySpendUsd: extrapolateMonthlySpend(
      privateSpendUsd,
      elapsedDaysInMonth,
      extrapolationDays,
    ),
    elapsedDaysInMonth,
  };
}

export function aggregatePrivateActionsBilling(
  payload: unknown,
  options: BillingAggregationOptions,
): BillingSummary {
  const items = extractUsageItems(payload);
  const primaryTier = getPrimaryTier(options.policy);
  const normalizedLookup = buildNormalizedVisibilityMap(options.repositoryVisibilityByName);
  const spendByRepository: Record<string, number> = {};
  const unresolvedRepos = new Set<string>();
  const datedPrivateRows: DatedPrivateSpendRow[] = [];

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
    const visibilityClass = classifyRepositoryVisibility(item, normalizedLookup);
    if (visibilityClass === "public") {
      publicExcludedRowCount += 1;
      continue;
    }
    if (visibilityClass === "unknown") {
      if (normalizedLookup.size === 0) {
        throw new RepositoryVisibilityLookupMissingError();
      }
      // Why: a deleted or renamed repository keeps its usage rows but has no visibility; counting it can only trip the budget early.
      unresolvedRepos.add(item.repositoryName?.trim() || "(missing-repository)");
    }
    const rowSpend = extractRowConsumedBudgetUsd(item);
    privateSpendUsd += rowSpend;
    privateNetOverageUsd += extractRowNetOverageUsd(item);
    privateMinutes += extractRowMinutes(item);
    privateRowCount += 1;
    const dayIndex = parseUtcDayIndex(item.date);
    if (dayIndex !== null) {
      datedPrivateRows.push({ dayIndex, spendUsd: rowSpend });
    }

    const repoKey = item.repositoryName?.trim() || "unknown-private-repo";
    spendByRepository[repoKey] = roundCurrency((spendByRepository[repoKey] ?? 0) + rowSpend);
  }

  const figures = deriveBudgetFigures(privateSpendUsd, primaryTier, options.policy, options.utcNow);
  const rolling = computeRollingSpendWindow(
    datedPrivateRows,
    options.policy.extrapolationDays,
    options.utcNow,
  );
  return Object.freeze({
    ...figures,
    ...rolling,
    privateNetOverageUsd: roundCurrency(privateNetOverageUsd),
    privateMinutes: roundCurrency(privateMinutes),
    privateRowCount,
    publicExcludedRowCount,
    nonActionsExcludedRowCount,
    spendByRepository: Object.freeze(spendByRepository),
    unresolvedRepositories: Object.freeze([...unresolvedRepos].sort(compareCodeUnits)),
    isSimulated: false,
  });
}

export function withUnresolvedRepositoryAlert(
  decision: FailoverDecision,
  billing: BillingSnapshot,
  callingRepositoryVisibility: string | undefined,
): FailoverDecision {
  const repositories = billing.ok ? billing.summary.unresolvedRepositories : [];
  if (repositories.length === 0) {
    return decision;
  }
  const isPrivateLog =
    callingRepositoryVisibility === VISIBILITY_PRIVATE ||
    callingRepositoryVisibility === VISIBILITY_INTERNAL;
  const subject = isPrivateLog
    ? repositories.join(", ")
    : `${repositories.length} (names are only shown in a private repository)`;
  const alert = Object.freeze({
    severity: ALERT_SEVERITIES.WARNING,
    code: ALERT_CODES.REPOSITORY_VISIBILITY_UNRESOLVED,
    message: `Counted as private because GitHub no longer lists them: ${subject}.`,
  });
  return Object.freeze({
    ...decision,
    alerts: Object.freeze([...decision.alerts, alert]),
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
  const figures = deriveBudgetFigures(simulatedSpendUsd, primaryTier, policy, utcNow);
  return Object.freeze({
    ...figures,
    rolling7DaySpendUsd: null,
    rolling7DayWindowDays: null,
    rolling7DayProjected30DaySpendUsd: null,
    privateNetOverageUsd: roundCurrency(
      Math.max(0, figures.privateSpendUsd - primaryTier.monthlyBudgetUsd),
    ),
    privateMinutes: 0,
    privateRowCount: 0,
    publicExcludedRowCount: 0,
    nonActionsExcludedRowCount: 0,
    spendByRepository: Object.freeze({}),
    unresolvedRepositories: Object.freeze([]),
    isSimulated: true,
  });
}
