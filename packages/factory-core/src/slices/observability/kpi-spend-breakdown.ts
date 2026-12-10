/**
 * Low-cardinality spend and waste breakdown accumulator for `computeKpiRollup`.
 * Zero I/O.
 */

import {
  sanitizeClosedToken,
  sanitizeCredentialName,
} from "../../shared/otel-telemetry.ts";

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

export interface KpiWasteSummary {
  readonly maxTurnsCount: number;
  readonly maxTurnsCostUsd: number;
  readonly fallbackHandoffCount: number;
  readonly fallbackCostUsd: number;
  readonly failedRunCostUsd: number;
  readonly handoffReasons: Readonly<Record<string, number>>;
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
  /(?:^|[-_\s])(?:maintenance|dependabot|repin|bump|sync-standards|check-links|audit-workflows|hygiene|janitor|housekeeping|docs-sync|release)(?:$|[-_\s])/u;

function roundUsd(value: number): number {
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

function readCredentialName(ev: Record<string, unknown>): string | null {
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

function readModels(ev: Record<string, unknown>): string[] {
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

function readLowerToken(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

interface MutableCategoryBucket {
  costUsd: number;
  runKeys: Set<string>;
  anonymousRuns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

interface MutableLaneBucket extends MutableCategoryBucket {
  readonly lane: string;
  readonly category: KpiSpendCategory;
  failedRuns: number;
  maxTurnsCount: number;
}

function emptyCategoryBucket(): MutableCategoryBucket {
  return {
    costUsd: 0,
    runKeys: new Set<string>(),
    anonymousRuns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
}

function addMetricsToBucket(
  bucket: MutableCategoryBucket,
  metrics: SpendRecordMetrics,
): void {
  bucket.costUsd += metrics.costUsd;
  bucket.inputTokens += metrics.inputTokens;
  bucket.outputTokens += metrics.outputTokens;
  bucket.cacheReadTokens += metrics.cacheReadTokens;
  bucket.cacheCreationTokens += metrics.cacheCreationTokens;
  if (metrics.workflowRunKey !== null) {
    bucket.runKeys.add(metrics.workflowRunKey);
  } else {
    bucket.anonymousRuns += 1;
  }
}

/**
 * Create a mutable accumulator for per-category, per-lane, per-credential, per-model,
 * and waste KPI breakdowns.
 */
export function createSpendBreakdownAccumulator() {
  const categories: Record<KpiSpendCategory, MutableCategoryBucket> = {
    factory: emptyCategoryBucket(),
    evals: emptyCategoryBucket(),
    maintenance: emptyCategoryBucket(),
  };
  const lanes = new Map<string, MutableLaneBucket>();
  const credentials = new Map<
    string,
    { costUsd: number; runs: number; handoffs: number }
  >();
  const models = new Map<string, { costUsd: number; runs: number }>();
  const handoffReasons = new Map<string, number>();

  let maxTurnsCount = 0;
  let maxTurnsCostUsd = 0;
  let fallbackHandoffCount = 0;
  let fallbackCostUsd = 0;
  let failedRunCostUsd = 0;

  function record(
    ev: Record<string, unknown>,
    metrics: SpendRecordMetrics,
  ): void {
    const lane =
      typeof ev.lane === "string" && ev.lane.trim() !== ""
        ? ev.lane.trim()
        : typeof ev.stage === "string" && ev.stage.trim() !== ""
          ? ev.stage.trim()
          : "unknown";
    const stage = typeof ev.stage === "string" ? ev.stage.trim() : "";
    const category = classifySpendCategory(
      lane,
      stage,
      ev.spendCategory ?? ev.category,
    );

    addMetricsToBucket(categories[category], metrics);

    let laneBucket = lanes.get(lane);
    if (!laneBucket) {
      laneBucket = {
        ...emptyCategoryBucket(),
        lane,
        category,
        failedRuns: 0,
        maxTurnsCount: 0,
      };
      lanes.set(lane, laneBucket);
    }
    addMetricsToBucket(laneBucket, metrics);

    const outcome = readLowerToken(ev.outcome);
    const failureClass = readLowerToken(ev.failureClass ?? ev.class);
    const stopReason = readLowerToken(ev.stopReason ?? ev.stop_reason);
    const isFailed =
      outcome === "failure" || outcome === "timeout" || outcome === "error";
    const isMaxTurns =
      failureClass === "max-turns" ||
      stopReason === "error_max_turns" ||
      stopReason === "max_turns";
    const rawHandoffReason = sanitizeClosedToken(ev.handoffReason);
    const isHandoff =
      ev.handoff === true ||
      (ev.handoff !== false && rawHandoffReason !== null);

    if (isFailed) {
      laneBucket.failedRuns += 1;
      failedRunCostUsd += metrics.costUsd;
    }
    if (isMaxTurns) {
      laneBucket.maxTurnsCount += 1;
      maxTurnsCount += 1;
      maxTurnsCostUsd += metrics.costUsd;
    }
    if (isHandoff) {
      fallbackHandoffCount += 1;
      fallbackCostUsd += metrics.costUsd;
      const reasonKey = rawHandoffReason ?? "unknown";
      handoffReasons.set(reasonKey, (handoffReasons.get(reasonKey) ?? 0) + 1);
    }

    const credName = readCredentialName(ev);
    if (credName !== null) {
      const credBucket = credentials.get(credName) ?? {
        costUsd: 0,
        runs: 0,
        handoffs: 0,
      };
      credBucket.costUsd += metrics.costUsd;
      credBucket.runs += 1;
      if (isHandoff) credBucket.handoffs += 1;
      credentials.set(credName, credBucket);
    }

    const evModels = readModels(ev);
    if (evModels.length > 0) {
      const costShare = metrics.costUsd / evModels.length;
      for (const modelName of evModels) {
        const modelBucket = models.get(modelName) ?? { costUsd: 0, runs: 0 };
        modelBucket.costUsd += costShare;
        modelBucket.runs += 1;
        models.set(modelName, modelBucket);
      }
    }
  }

  function freezeCategory(bucket: MutableCategoryBucket): KpiCategorySpend {
    return Object.freeze({
      costUsd: roundUsd(bucket.costUsd),
      runs: bucket.runKeys.size + bucket.anonymousRuns,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cacheReadTokens: bucket.cacheReadTokens,
      cacheCreationTokens: bucket.cacheCreationTokens,
    });
  }

  function finalize(): KpiSpendBreakdowns {
    const spendByLane: KpiLaneSpend[] = [...lanes.values()]
      .map((b) =>
        Object.freeze({
          lane: b.lane,
          category: b.category,
          costUsd: roundUsd(b.costUsd),
          runs: b.runKeys.size + b.anonymousRuns,
          failedRuns: b.failedRuns,
          maxTurnsCount: b.maxTurnsCount,
          inputTokens: b.inputTokens,
          outputTokens: b.outputTokens,
          cacheReadTokens: b.cacheReadTokens,
          cacheCreationTokens: b.cacheCreationTokens,
        }),
      )
      .sort(
        (a, b) =>
          b.costUsd - a.costUsd ||
          b.runs - a.runs ||
          a.lane.localeCompare(b.lane),
      );

    const spendByCredential = Object.freeze(
      Object.fromEntries(
        [...credentials.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [
            k,
            Object.freeze({
              costUsd: roundUsd(v.costUsd),
              runs: v.runs,
              handoffs: v.handoffs,
            }),
          ]),
      ),
    );

    const spendByModel = Object.freeze(
      Object.fromEntries(
        [...models.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [
            k,
            Object.freeze({
              costUsd: roundUsd(v.costUsd),
              runs: v.runs,
            }),
          ]),
      ),
    );

    const sortedHandoffReasons = Object.freeze(
      Object.fromEntries(
        [...handoffReasons.entries()].sort(([a], [b]) => a.localeCompare(b)),
      ),
    );

    return Object.freeze({
      spendByCategory: Object.freeze({
        factory: freezeCategory(categories.factory),
        evals: freezeCategory(categories.evals),
        maintenance: freezeCategory(categories.maintenance),
      }),
      spendByLane: Object.freeze(spendByLane),
      spendByCredential,
      spendByModel,
      wasteSummary: Object.freeze({
        maxTurnsCount,
        maxTurnsCostUsd: roundUsd(maxTurnsCostUsd),
        fallbackHandoffCount,
        fallbackCostUsd: roundUsd(fallbackCostUsd),
        failedRunCostUsd: roundUsd(failedRunCostUsd),
        handoffReasons: sortedHandoffReasons,
      }),
    });
  }

  return { record, finalize };
}
