/**
 * Strict boundary coercion for spend and waste KPI breakdowns in dashboard snapshots.
 * Zero I/O. Coerces all numerics to non-negative finite values and strips raw secret-like
 * credential keys so untrusted JSON can never leak secrets or `NaN`/`undefined`.
 */

import type {
  ComputedKpiRollup,
  KpiCategorySpend,
  KpiCredentialSpend,
  KpiLaneSpend,
  KpiModelSpend,
  KpiSpendByCategory,
  KpiSpendCategory,
  KpiWasteSummary,
} from "../../shared/kpi-types.ts";
import type { SpendBreakdownSummary } from "../../shared/types.ts";
import { toFiniteNumber } from "./formatters.ts";

const SAFE_CREDENTIAL_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/u;
const SECRET_VALUE_PREFIXES = [
  /^sk-/iu,
  /^gh[pousr]_/u,
  /^github_pat_/u,
  /^AIza/u,
  /^xox[baprs]-/u,
  /^eyJ/u,
];
const VALID_CATEGORIES = new Set<KpiSpendCategory>([
  "automation",
  "evals",
  "maintenance",
]);

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonNeg(value: unknown): number {
  return Math.max(0, toFiniteNumber(value));
}

function roundUsd(value: unknown): number {
  return Math.round(nonNeg(value) * 1_000_000) / 1_000_000;
}

function sanitizeCredentialKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!SAFE_CREDENTIAL_PATTERN.test(trimmed)) return null;
  if (SECRET_VALUE_PREFIXES.some((re) => re.test(trimmed))) return null;
  return trimmed;
}

function sanitizeCategorySpend(raw: unknown): KpiCategorySpend {
  const c = asRecord(raw);
  return Object.freeze({
    costUsd: roundUsd(c.costUsd),
    runs: Math.round(nonNeg(c.runs)),
    inputTokens: Math.round(nonNeg(c.inputTokens)),
    outputTokens: Math.round(nonNeg(c.outputTokens)),
    cacheReadTokens: Math.round(nonNeg(c.cacheReadTokens)),
    cacheCreationTokens: Math.round(nonNeg(c.cacheCreationTokens)),
  });
}

function sanitizeSpendByCategory(raw: unknown): KpiSpendByCategory {
  const obj = asRecord(raw);
  return Object.freeze({
    automation: sanitizeCategorySpend(obj.automation),
    evals: sanitizeCategorySpend(obj.evals),
    maintenance: sanitizeCategorySpend(obj.maintenance),
  });
}

function sanitizeSpendByLane(raw: unknown): readonly KpiLaneSpend[] {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const out: KpiLaneSpend[] = [];
  for (const entry of raw) {
    const r = asRecord(entry);
    const lane = typeof r.lane === "string" ? r.lane.trim() : "";
    if (!lane) continue;
    const rawCat =
      typeof r.category === "string"
        ? (r.category.trim() as KpiSpendCategory)
        : "automation";
    const category: KpiSpendCategory = VALID_CATEGORIES.has(rawCat)
      ? rawCat
      : "automation";
    out.push(
      Object.freeze({
        lane,
        category,
        costUsd: roundUsd(r.costUsd),
        runs: Math.round(nonNeg(r.runs)),
        failedRuns: Math.round(nonNeg(r.failedRuns)),
        maxTurnsCount: Math.round(nonNeg(r.maxTurnsCount)),
        inputTokens: Math.round(nonNeg(r.inputTokens)),
        outputTokens: Math.round(nonNeg(r.outputTokens)),
        cacheReadTokens: Math.round(nonNeg(r.cacheReadTokens)),
        cacheCreationTokens: Math.round(nonNeg(r.cacheCreationTokens)),
      }),
    );
  }
  out.sort(
    (a, b) =>
      b.costUsd - a.costUsd || b.runs - a.runs || a.lane.localeCompare(b.lane),
  );
  return Object.freeze(out);
}

function sanitizeSpendByCredential(
  raw: unknown,
): Readonly<Record<string, KpiCredentialSpend>> {
  const obj = asRecord(raw);
  const entries: [string, KpiCredentialSpend][] = [];
  for (const [key, val] of Object.entries(obj)) {
    const safeKey = sanitizeCredentialKey(key);
    if (!safeKey) continue;
    const rec = asRecord(val);
    entries.push([
      safeKey,
      Object.freeze({
        costUsd: roundUsd(rec.costUsd),
        runs: Math.round(nonNeg(rec.runs)),
        handoffs: Math.round(nonNeg(rec.handoffs)),
      }),
    ]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return Object.freeze(Object.fromEntries(entries));
}

function sanitizeSpendByModel(
  raw: unknown,
): Readonly<Record<string, KpiModelSpend>> {
  const obj = asRecord(raw);
  const entries: [string, KpiModelSpend][] = [];
  for (const [key, val] of Object.entries(obj)) {
    const model = key.trim();
    if (!model) continue;
    const rec = asRecord(val);
    entries.push([
      model,
      Object.freeze({
        costUsd: roundUsd(rec.costUsd),
        runs: Math.round(nonNeg(rec.runs)),
      }),
    ]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return Object.freeze(Object.fromEntries(entries));
}

export function sanitizeWasteSummary(raw: unknown): KpiWasteSummary {
  const w = asRecord(raw);
  const rawReasons = asRecord(w.handoffReasons);
  const reasonEntries: [string, number][] = [];
  for (const [key, val] of Object.entries(rawReasons)) {
    const cleanKey = key.trim();
    if (!cleanKey) continue;
    const count = Math.round(nonNeg(val));
    if (count > 0) reasonEntries.push([cleanKey, count]);
  }
  reasonEntries.sort(([a], [b]) => a.localeCompare(b));

  const rawByRepo = asRecord(w.maxTurnsByRepo);
  const repoEntries: [
    string,
    { readonly count: number; readonly costUsd: number },
  ][] = [];
  for (const [repoKey, val] of Object.entries(rawByRepo)) {
    const cleanRepo = repoKey.trim();
    if (!cleanRepo) continue;
    const rec = asRecord(val);
    const count = Math.round(nonNeg(rec.count));
    if (count > 0) {
      repoEntries.push([
        cleanRepo,
        Object.freeze({ count, costUsd: roundUsd(rec.costUsd) }),
      ]);
    }
  }
  repoEntries.sort(
    (a, b) =>
      b[1].count - a[1].count ||
      b[1].costUsd - a[1].costUsd ||
      a[0].localeCompare(b[0]),
  );

  return Object.freeze({
    maxTurnsCount: Math.round(nonNeg(w.maxTurnsCount)),
    maxTurnsCostUsd: roundUsd(w.maxTurnsCostUsd),
    fallbackHandoffCount: Math.round(nonNeg(w.fallbackHandoffCount)),
    fallbackCostUsd: roundUsd(w.fallbackCostUsd),
    failedRunCostUsd: roundUsd(w.failedRunCostUsd),
    handoffReasons: Object.freeze(Object.fromEntries(reasonEntries)),
    ...(repoEntries.length > 0
      ? { maxTurnsByRepo: Object.freeze(Object.fromEntries(repoEntries)) }
      : {}),
  });
}

export function sanitizeSpendBreakdowns(rawRollup: Record<string, unknown>) {
  return Object.freeze({
    spendByCategory: sanitizeSpendByCategory(rawRollup.spendByCategory),
    spendByLane: sanitizeSpendByLane(rawRollup.spendByLane),
    spendByCredential: sanitizeSpendByCredential(rawRollup.spendByCredential),
    spendByModel: sanitizeSpendByModel(rawRollup.spendByModel),
    wasteSummary: sanitizeWasteSummary(rawRollup.wasteSummary),
  });
}

export function buildSanitizedSpendBreakdown(
  rollup: ComputedKpiRollup,
): SpendBreakdownSummary {
  return Object.freeze({
    totalCostUsd: rollup.tokenUsage.totalCostUsd,
    totalInputTokens: rollup.tokenUsage.totalInputTokens,
    totalOutputTokens: rollup.tokenUsage.totalOutputTokens,
    totalCacheReadTokens: rollup.tokenUsage.totalCacheReadTokens,
    totalCacheCreationTokens: rollup.tokenUsage.totalCacheCreationTokens,
    spendByCategory: rollup.spendByCategory,
    spendByLane: rollup.spendByLane,
    spendByCredential: rollup.spendByCredential,
    spendByModel: rollup.spendByModel,
  });
}
