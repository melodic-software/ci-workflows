/**
 * Low-cardinality spend and waste breakdown types and pure field readers
 * for `slices/observability/kpi-spend-breakdown.ts`. Zero I/O.
 */

import { sanitizeCredentialName } from "../../shared/otel-telemetry.ts";

export type KpiSpendCategory = "factory" | "evals" | "maintenance";

export interface KpiCategorySpend {
  readonly costUsd: number;
  readonly runs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

export interface KpiSpendByCategory {
  readonly factory: KpiCategorySpend;
  readonly evals: KpiCategorySpend;
  readonly maintenance: KpiCategorySpend;
}

export interface KpiLaneSpend {
  readonly lane: string;
  readonly category: KpiSpendCategory;
  readonly costUsd: number;
  readonly runs: number;
  readonly failedRuns: number;
  readonly maxTurnsCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

export interface KpiCredentialSpend {
  readonly costUsd: number;
  readonly runs: number;
  readonly handoffs: number;
}

export interface KpiModelSpend {
  readonly costUsd: number;
  readonly runs: number;
}

export interface KpiRepoWasteEntry {
  readonly count: number;
  readonly costUsd: number;
}

export interface KpiWasteSummary {
  readonly maxTurnsCount: number;
  readonly maxTurnsCostUsd: number;
  readonly fallbackHandoffCount: number;
  readonly fallbackCostUsd: number;
  readonly failedRunCostUsd: number;
  readonly handoffReasons: Readonly<Record<string, number>>;
  readonly maxTurnsByRepo?: Readonly<Record<string, KpiRepoWasteEntry>>;
}

export interface KpiSpendBreakdowns {
  readonly spendByCategory: KpiSpendByCategory;
  readonly spendByLane: readonly KpiLaneSpend[];
  readonly spendByCredential: Readonly<Record<string, KpiCredentialSpend>>;
  readonly spendByModel: Readonly<Record<string, KpiModelSpend>>;
  readonly wasteSummary: KpiWasteSummary;
}

export interface SpendRecordMetrics {
  readonly workflowRunKey: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly costUsd: number;
}

const EVAL_PATTERN =
  /(?:^|[-_\s])(?:eval|evals|benchmark|ablation|harness)(?:$|[-_\s])/u;
const MAINTENANCE_PATTERN =
  /(?:^|[-_\s])(?:maintenance|dependabot|repin|bump|sync-standards|check-links|audit-workflows|hygiene|janitor|housekeeping|docs-sync|release|upstream-apply-changelog|post-merge-test-mutation)(?:$|[-_\s])/u;

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Classify a lane/stage pair into a low-cardinality spend category.
 */
export function classifySpendCategory(
  lane: string,
  stage = "",
  explicitCategory?: unknown,
): KpiSpendCategory {
  if (
    explicitCategory === "factory" ||
    explicitCategory === "evals" ||
    explicitCategory === "maintenance"
  ) {
    return explicitCategory;
  }
  const combined = `${lane.toLowerCase()} ${stage.toLowerCase()}`;
  if (EVAL_PATTERN.test(combined)) return "evals";
  if (MAINTENANCE_PATTERN.test(combined)) return "maintenance";
  return "factory";
}

export function readCredentialName(ev: Record<string, unknown>): string | null {
  const rawCred = ev.credential;
  if (typeof rawCred === "string") {
    const safe = sanitizeCredentialName(rawCred);
    if (safe) return safe;
  } else if (
    rawCred &&
    typeof rawCred === "object" &&
    !Array.isArray(rawCred)
  ) {
    const obj = rawCred as Record<string, unknown>;
    const safe =
      sanitizeCredentialName(obj.secret) ?? sanitizeCredentialName(obj.role);
    if (safe) return safe;
  }
  return (
    sanitizeCredentialName(ev.credentialSecretName) ??
    sanitizeCredentialName(ev.credential_secret_name)
  );
}

export function readModels(ev: Record<string, unknown>): string[] {
  const out = new Set<string>();
  if (Array.isArray(ev.models)) {
    for (const item of ev.models) {
      if (typeof item === "string" && item.trim() !== "") {
        out.add(item.trim());
      }
    }
  } else if (typeof ev.model === "string" && ev.model.trim() !== "") {
    out.add(ev.model.trim());
  }
  return [...out];
}

export function readLowerToken(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}
