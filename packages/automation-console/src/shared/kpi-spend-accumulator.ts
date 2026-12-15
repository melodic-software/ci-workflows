/**
 * Low-cardinality spend and waste breakdown accumulator for console KPI rollups.
 * Zero Node builtins, zero I/O.
 */

import {
  classifySpendCategory,
  type KpiCategorySpend,
  type KpiCredentialSpend,
  type KpiLaneSpend,
  type KpiModelSpend,
  type KpiRepoWasteEntry,
  type KpiSpendBreakdowns,
  type KpiSpendCategory,
  readCredentialName,
  readLowerToken,
  readModels,
  roundUsd,
  type SpendRecordMetrics,
  sanitizeClosedTokenKey,
} from "./kpi-types.ts";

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

interface EventFlags {
  readonly isSkipped: boolean;
  readonly isFailed: boolean;
  readonly isMaxTurns: boolean;
  readonly rawHandoffReason: string | null;
  readonly isHandoff: boolean;
  readonly hasMetrics: boolean;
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

function resolveSpendLane(ev: Record<string, unknown>): {
  readonly lane: string;
  readonly stage: string;
} {
  const stage = typeof ev.stage === "string" ? ev.stage.trim() : "";
  if (typeof ev.lane === "string" && ev.lane.trim() !== "") {
    return { lane: ev.lane.trim(), stage };
  }
  if (typeof ev.capability === "string" && ev.capability.trim() !== "") {
    return { lane: ev.capability.trim(), stage };
  }
  return { lane: stage !== "" ? stage : "unknown", stage };
}

function readEventFlags(
  ev: Record<string, unknown>,
  metrics: SpendRecordMetrics,
): EventFlags {
  const outcome = readLowerToken(ev.outcome);
  const failureClass = readLowerToken(ev.failureClass ?? ev.class);
  const stopReason = readLowerToken(ev.stopReason ?? ev.stop_reason);
  const isSkipped =
    outcome === "skip" || (typeof ev.skipped === "boolean" && ev.skipped);
  const isFailed =
    outcome === "failure" || outcome === "timeout" || outcome === "error";
  const isMaxTurns =
    failureClass === "max-turns" ||
    stopReason === "error_max_turns" ||
    stopReason === "max_turns";
  const rawHandoffReason = sanitizeClosedTokenKey(ev.handoffReason);
  const handoffBool = typeof ev.handoff === "boolean" ? ev.handoff : null;
  const isHandoff =
    handoffBool === null ? rawHandoffReason !== null : handoffBool;
  const hasMetrics =
    metrics.costUsd > 0 ||
    metrics.inputTokens > 0 ||
    metrics.outputTokens > 0 ||
    metrics.cacheReadTokens > 0 ||
    metrics.cacheCreationTokens > 0;
  return {
    isSkipped,
    isFailed,
    isMaxTurns,
    rawHandoffReason,
    isHandoff,
    hasMetrics,
  };
}

function readEventRepository(ev: Record<string, unknown>): string {
  const raw =
    typeof ev.repository === "string"
      ? ev.repository.trim()
      : typeof ev.repo === "string"
        ? ev.repo.trim()
        : "";
  return raw !== "" && raw.toLowerCase() !== "unknown" ? raw : "";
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

function freezeLanes(
  lanes: Map<string, MutableLaneBucket>,
): readonly KpiLaneSpend[] {
  const items: KpiLaneSpend[] = [...lanes.values()]
    .map((bucket) =>
      Object.freeze({
        lane: bucket.lane,
        category: bucket.category,
        costUsd: roundUsd(bucket.costUsd),
        runs: bucket.runKeys.size + bucket.anonymousRuns,
        failedRuns: bucket.failedRuns,
        maxTurnsCount: bucket.maxTurnsCount,
        inputTokens: bucket.inputTokens,
        outputTokens: bucket.outputTokens,
        cacheReadTokens: bucket.cacheReadTokens,
        cacheCreationTokens: bucket.cacheCreationTokens,
      }),
    )
    .sort(
      (a, b) =>
        b.costUsd - a.costUsd ||
        b.runs - a.runs ||
        a.lane.localeCompare(b.lane),
    );
  return Object.freeze(items);
}

function freezeSortedRecord<T extends object>(
  entries: Iterable<readonly [string, T]>,
): Readonly<Record<string, T>> {
  return Object.freeze(
    Object.fromEntries(
      [...entries]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, Object.freeze(value)]),
    ),
  );
}

function freezeMaxTurnsByRepo(
  maxTurnsByRepo: Map<string, { count: number; costUsd: number }>,
): Readonly<Record<string, KpiRepoWasteEntry>> | undefined {
  if (maxTurnsByRepo.size === 0) return undefined;
  const entries = [...maxTurnsByRepo.entries()]
    .sort(
      (a, b) =>
        b[1].count - a[1].count ||
        b[1].costUsd - a[1].costUsd ||
        a[0].localeCompare(b[0]),
    )
    .map(
      ([repo, stats]) =>
        [
          repo,
          Object.freeze({
            count: stats.count,
            costUsd: roundUsd(stats.costUsd),
          }),
        ] as const,
    );
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * Create a mutable accumulator for per-category, per-lane, per-credential, per-model,
 * and waste KPI breakdowns.
 */
export function createSpendBreakdownAccumulator() {
  const categories: Record<KpiSpendCategory, MutableCategoryBucket> = {
    automation: emptyCategoryBucket(),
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

  function recordCredential(
    ev: Record<string, unknown>,
    metrics: SpendRecordMetrics,
    flags: EventFlags,
  ): void {
    const emptySkip = flags.isSkipped && !flags.hasMetrics && !flags.isHandoff;
    if (emptySkip) return;
    const credName =
      readCredentialName(ev) ?? (flags.hasMetrics ? "unattributed" : null);
    if (credName === null) return;
    const bucket = credentials.get(credName) ?? {
      costUsd: 0,
      runs: 0,
      handoffs: 0,
    };
    bucket.costUsd += metrics.costUsd;
    bucket.runs += 1;
    if (flags.isHandoff) bucket.handoffs += 1;
    credentials.set(credName, bucket);
  }

  function recordModels(
    ev: Record<string, unknown>,
    metrics: SpendRecordMetrics,
    flags: EventFlags,
  ): void {
    if (flags.isSkipped && !flags.hasMetrics && !flags.isHandoff) return;
    const evModels = readModels(ev);
    if (evModels.length === 0) return;
    const costShare = metrics.costUsd / evModels.length;
    for (const modelName of evModels) {
      const bucket = models.get(modelName) ?? { costUsd: 0, runs: 0 };
      bucket.costUsd += costShare;
      bucket.runs += 1;
      models.set(modelName, bucket);
    }
  }

  function record(
    ev: Record<string, unknown>,
    metrics: SpendRecordMetrics,
  ): void {
    const { lane, stage } = resolveSpendLane(ev);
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

    const flags = readEventFlags(ev, metrics);
    if (flags.isFailed) {
      laneBucket.failedRuns += 1;
      failedRunCostUsd += metrics.costUsd;
    }
    if (flags.isMaxTurns) {
      laneBucket.maxTurnsCount += 1;
      maxTurnsCount += 1;
      maxTurnsCostUsd += metrics.costUsd;
      const repo = readEventRepository(ev);
      if (repo !== "") {
        const repoBucket = maxTurnsByRepo.get(repo) ?? { count: 0, costUsd: 0 };
        repoBucket.count += 1;
        repoBucket.costUsd += metrics.costUsd;
        maxTurnsByRepo.set(repo, repoBucket);
      }
    }
    if (flags.isHandoff) {
      fallbackHandoffCount += 1;
      fallbackCostUsd += metrics.costUsd;
      const reasonKey = flags.rawHandoffReason ?? "unknown";
      handoffReasons.set(reasonKey, (handoffReasons.get(reasonKey) ?? 0) + 1);
    }
    recordCredential(ev, metrics, flags);
    recordModels(ev, metrics, flags);
  }

  function finalize(): KpiSpendBreakdowns {
    const sortedCreds: [string, KpiCredentialSpend][] = [
      ...credentials.entries(),
    ].map(([key, value]) => [
      key,
      {
        costUsd: roundUsd(value.costUsd),
        runs: value.runs,
        handoffs: value.handoffs,
      },
    ]);
    const sortedModels: [string, KpiModelSpend][] = [...models.entries()].map(
      ([key, value]) => [
        key,
        { costUsd: roundUsd(value.costUsd), runs: value.runs },
      ],
    );
    const sortedReasons = Object.freeze(
      Object.fromEntries(
        [...handoffReasons.entries()].sort(([a], [b]) => a.localeCompare(b)),
      ),
    );
    const sortedMaxTurnsByRepo = freezeMaxTurnsByRepo(maxTurnsByRepo);

    return Object.freeze({
      spendByCategory: Object.freeze({
        automation: freezeCategory(categories.automation),
        evals: freezeCategory(categories.evals),
        maintenance: freezeCategory(categories.maintenance),
      }),
      spendByLane: freezeLanes(lanes),
      spendByCredential: freezeSortedRecord(sortedCreds),
      spendByModel: freezeSortedRecord(sortedModels),
      wasteSummary: Object.freeze({
        maxTurnsCount,
        maxTurnsCostUsd: roundUsd(maxTurnsCostUsd),
        fallbackHandoffCount,
        fallbackCostUsd: roundUsd(fallbackCostUsd),
        failedRunCostUsd: roundUsd(failedRunCostUsd),
        handoffReasons: sortedReasons,
        ...(sortedMaxTurnsByRepo
          ? { maxTurnsByRepo: sortedMaxTurnsByRepo }
          : {}),
      }),
    });
  }

  return { record, finalize };
}
