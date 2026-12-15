/**
 * Low-cardinality spend, waste, and KPI rollup types and pure field readers.
 * Zero Node builtins, zero I/O.
 */

export type KpiSpendCategory = "automation" | "evals" | "maintenance";

export interface KpiCategorySpend {
  readonly costUsd: number;
  readonly runs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

export interface KpiSpendByCategory {
  readonly automation: KpiCategorySpend;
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
  readonly maxTurnsByRepo?:
    | Readonly<Record<string, KpiRepoWasteEntry>>
    | undefined;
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

export interface KpiRollup {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly e2eLeadTime: {
    readonly count: number;
    readonly p50Ms: number | null;
    readonly p90Ms: number | null;
    readonly minMs: number | null;
    readonly maxMs: number | null;
  };
  readonly workflowSkipRepeat: {
    readonly totalRuns: number;
    readonly skippedRuns: number;
    readonly skipRate: number;
    readonly repeatRuns: number;
    readonly repeatRate: number;
  };
  readonly prCiHoldChurn: {
    readonly totalPrs: number;
    readonly ciHoldEvents: number;
    readonly rechecksAfterHold: number;
    readonly churnRate: number;
  };
  readonly mergeQueue: {
    readonly enqueuedCount: number;
    readonly evictedCount: number;
    readonly evictionRate: number;
    readonly residencyP50Ms: number | null;
    readonly residencyP90Ms: number | null;
  };
  readonly concurrencySaturation: {
    readonly samples: number;
    readonly maxActiveSlots: number;
    readonly maxConcurrent: number;
    readonly avgUtilization: number;
    readonly saturatedCount: number;
    readonly saturationRate: number;
  };
  readonly tokenUsage: {
    readonly totalInputTokens: number;
    readonly totalOutputTokens: number;
    readonly totalCacheReadTokens: number;
    readonly totalCacheCreationTokens?: number | undefined;
    readonly peakLegTokens: number;
    readonly peakRunTokens: number;
    readonly totalCostUsd: number;
  };
  readonly autonomousMerge: {
    readonly totalMerges: number;
    readonly autonomousMerges: number;
    readonly humanAssistedMerges: number;
    readonly autonomousMergeShare: number;
    readonly laneEligibleMerges: number;
    readonly laneEligibleAutonomousMerges: number;
    readonly laneEligibleManualMerges: number;
    readonly humanAuthoredMerges: number;
    readonly laneEligibleAutonomousMergeShare: number;
  };
  readonly postMergeRevert: {
    readonly totalMerges: number;
    readonly revertedMerges: number;
    readonly revertRate: number;
  };
  readonly perfBudget: {
    readonly checksCount: number;
    readonly budgetBreaches: number;
    readonly maxDurationMs: number | null;
    readonly p95DurationMs: number | null;
    readonly budgetMs: number;
  };
  readonly spendByCategory?: KpiSpendByCategory | undefined;
  readonly spendByLane?: readonly KpiLaneSpend[] | undefined;
  readonly spendByCredential?:
    | Readonly<Record<string, KpiCredentialSpend>>
    | undefined;
  readonly spendByModel?: Readonly<Record<string, KpiModelSpend>> | undefined;
  readonly wasteSummary?: KpiWasteSummary | undefined;
}

export interface ComputedKpiRollup extends KpiRollup {
  readonly tokenUsage: KpiRollup["tokenUsage"] & {
    readonly totalCacheCreationTokens: number;
  };
  readonly spendByCategory: KpiSpendByCategory;
  readonly spendByLane: readonly KpiLaneSpend[];
  readonly spendByCredential: Readonly<Record<string, KpiCredentialSpend>>;
  readonly spendByModel: Readonly<Record<string, KpiModelSpend>>;
  readonly wasteSummary: KpiWasteSummary;
}

const SAFE_CREDENTIAL_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/u;
const SECRET_VALUE_PREFIXES = [
  /^sk-/iu,
  /^gh[pousr]_/u,
  /^github_pat_/u,
  /^AIza/u,
  /^xox[baprs]-/u,
  /^eyJ/u,
];
const CLOSED_TOKEN_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/iu;

const EVAL_PATTERN =
  /(?:^|[-_\s])(?:eval|evals|benchmark|ablation|harness)(?:$|[-_\s])/u;
const MAINTENANCE_PATTERN =
  /(?:^|[-_\s])(?:maintenance|dependabot|repin|bump|sync-standards|check-links|audit-workflows|hygiene|janitor|housekeeping|docs-sync|release|upstream-apply-changelog|run-mutation-tests|mutation-testing|tidy-code|code-tidying|scan-architecture|architecture-scanning|measure-skill-edit|file-demotion-issues)(?:$|[-_\s])/u;

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Sanitize a credential secret or role name so raw token values are stripped.
 */
export function sanitizeCredentialToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!SAFE_CREDENTIAL_PATTERN.test(trimmed)) return null;
  if (SECRET_VALUE_PREFIXES.some((pattern) => pattern.test(trimmed))) {
    return null;
  }
  return trimmed;
}

/**
 * Sanitize a closed low-cardinality token such as `stopReason` or `handoffReason`.
 */
export function sanitizeClosedTokenKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return CLOSED_TOKEN_PATTERN.test(trimmed) ? trimmed : null;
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
    explicitCategory === "automation" ||
    explicitCategory === "evals" ||
    explicitCategory === "maintenance"
  ) {
    return explicitCategory;
  }
  const combined = `${lane.toLowerCase()} ${stage.toLowerCase()}`;
  if (EVAL_PATTERN.test(combined)) return "evals";
  if (MAINTENANCE_PATTERN.test(combined)) return "maintenance";
  return "automation";
}

export function readCredentialName(ev: Record<string, unknown>): string | null {
  const rawCred = ev.credential;
  if (typeof rawCred === "string") {
    const safe = sanitizeCredentialToken(rawCred);
    if (safe) return safe;
  } else if (
    rawCred !== null &&
    typeof rawCred === "object" &&
    !Array.isArray(rawCred)
  ) {
    const obj = rawCred as Record<string, unknown>;
    const safe =
      sanitizeCredentialToken(obj.secret) ??
      sanitizeCredentialToken(obj.role) ??
      sanitizeCredentialToken(obj.kind);
    if (safe) return safe;
  }
  return (
    sanitizeCredentialToken(ev.credentialSecretName) ??
    sanitizeCredentialToken(ev.credential_secret_name) ??
    sanitizeCredentialToken(ev.credentialRef)
  );
}

export function readModels(ev: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const source = Array.isArray(ev.models)
    ? ev.models
    : Array.isArray(ev.modelsUsed)
      ? ev.modelsUsed
      : null;
  if (source !== null) {
    for (const item of source) {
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
