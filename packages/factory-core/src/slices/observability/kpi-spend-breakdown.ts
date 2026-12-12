/**
 * Low-cardinality spend and waste breakdown accumulator for `computeKpiRollup`.
 * Zero I/O.
 */

import { sanitizeClosedToken } from "../../shared/otel-telemetry.ts";
import {
  classifySpendCategory,
  type KpiCategorySpend,
  type KpiCredentialSpend,
  type KpiLaneSpend,
  type KpiModelSpend,
  type KpiRepoWasteEntry,
  type KpiSpendBreakdowns,
  type KpiSpendByCategory,
  type KpiSpendCategory,
  type KpiWasteSummary,
  readCredentialName,
  readLowerToken,
  readModels,
  roundUsd,
  type SpendRecordMetrics,
} from "./kpi-spend-types.ts";

export {
  classifySpendCategory,
  type KpiCategorySpend,
  type KpiCredentialSpend,
  type KpiLaneSpend,
  type KpiModelSpend,
  type KpiRepoWasteEntry,
  type KpiSpendBreakdowns,
  type KpiSpendByCategory,
  type KpiSpendCategory,
  type KpiWasteSummary,
  type SpendRecordMetrics,
};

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
  const maxTurnsByRepo = new Map<string, { count: number; costUsd: number }>();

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
    const isSkipped = outcome === "skip" || ev.skipped === true;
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
    const hasSpendOrTokens =
      metrics.costUsd > 0 ||
      metrics.inputTokens > 0 ||
      metrics.outputTokens > 0 ||
      metrics.cacheReadTokens > 0 ||
      metrics.cacheCreationTokens > 0;

    if (isFailed) {
      laneBucket.failedRuns += 1;
      failedRunCostUsd += metrics.costUsd;
    }
    if (isMaxTurns) {
      laneBucket.maxTurnsCount += 1;
      maxTurnsCount += 1;
      maxTurnsCostUsd += metrics.costUsd;
      const rawRepo =
        typeof ev.repository === "string"
          ? ev.repository.trim()
          : typeof ev.repo === "string"
            ? ev.repo.trim()
            : "";
      if (rawRepo !== "" && rawRepo.toLowerCase() !== "unknown") {
        const repoBucket = maxTurnsByRepo.get(rawRepo) ?? {
          count: 0,
          costUsd: 0,
        };
        repoBucket.count += 1;
        repoBucket.costUsd += metrics.costUsd;
        maxTurnsByRepo.set(rawRepo, repoBucket);
      }
    }
    if (isHandoff) {
      fallbackHandoffCount += 1;
      fallbackCostUsd += metrics.costUsd;
      const reasonKey = rawHandoffReason ?? "unknown";
      handoffReasons.set(reasonKey, (handoffReasons.get(reasonKey) ?? 0) + 1);
    }

    const skipZeroMetricSkip = isSkipped && !hasSpendOrTokens && !isHandoff;
    const credName =
      readCredentialName(ev) ?? (hasSpendOrTokens ? "unattributed" : null);
    if (credName !== null && !skipZeroMetricSkip) {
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

    const evModels = skipZeroMetricSkip ? [] : readModels(ev);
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

    const sortedMaxTurnsByRepo =
      maxTurnsByRepo.size > 0
        ? Object.freeze(
            Object.fromEntries(
              [...maxTurnsByRepo.entries()]
                .sort(
                  (a, b) =>
                    b[1].count - a[1].count ||
                    b[1].costUsd - a[1].costUsd ||
                    a[0].localeCompare(b[0]),
                )
                .map(([k, v]) => [
                  k,
                  Object.freeze({
                    count: v.count,
                    costUsd: roundUsd(v.costUsd),
                  }),
                ]),
            ),
          )
        : undefined;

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
        ...(sortedMaxTurnsByRepo
          ? { maxTurnsByRepo: sortedMaxTurnsByRepo }
          : {}),
      }),
    });
  }

  return { record, finalize };
}
