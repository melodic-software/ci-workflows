/**
 * Canonical 7-stage factory lifecycle taxonomy derived from `@melodic-software/factory-core`.
 * Zero I/O, zero dual lane taxonomies, zero legacy retired lane names.
 */

import {
  computePercentile,
  DEFAULT_FACTORY_CONFIG,
  DEFAULT_PR_STAGE_ORDER,
  type KpiRollup,
} from "@melodic-software/factory-core";
import type {
  FleetStatusReport,
  RepoConventionSummary,
  TraceQueryReport,
} from "../../shared/types.ts";

export {
  AI_AUXILIARY_WORKFLOW_CATEGORIES,
  resolveAiWorkflowCategory,
} from "./ai-workflow-taxonomy.ts";

export type FactoryLifecycleStageId =
  | "intake"
  | "dossier"
  | "work"
  | "pr-pipeline"
  | "unblock"
  | "merge"
  | "sweep";

export interface FactoryLifecycleStageDef {
  readonly id: FactoryLifecycleStageId;
  readonly workflowLane: keyof typeof DEFAULT_FACTORY_CONFIG.lanes;
  readonly label: string;
  readonly order: number;
}

const RAW_LIFECYCLE_STAGES: readonly FactoryLifecycleStageDef[] = [
  Object.freeze({
    id: "intake",
    workflowLane: "factory-intake",
    label: "Issue intake",
    order: 1,
  }),
  Object.freeze({
    id: "dossier",
    workflowLane: "factory-dossier",
    label: "Issue context",
    order: 2,
  }),
  Object.freeze({
    id: "work",
    workflowLane: "factory-work",
    label: "Work",
    order: 3,
  }),
  Object.freeze({
    id: "pr-pipeline",
    workflowLane: "factory-pr-pipeline",
    label: "Pull request checks",
    order: 4,
  }),
  Object.freeze({
    id: "unblock",
    workflowLane: "factory-pr-pipeline-unblock",
    label: "Resolve blockers",
    order: 5,
  }),
  Object.freeze({
    id: "merge",
    workflowLane: "factory-pr-pipeline-merge",
    label: "Merge",
    order: 6,
  }),
  Object.freeze({
    id: "sweep",
    workflowLane: "factory-sweep",
    label: "Scheduled checks",
    order: 7,
  }),
];

for (const stageDef of RAW_LIFECYCLE_STAGES) {
  if (!(stageDef.workflowLane in DEFAULT_FACTORY_CONFIG.lanes)) {
    throw new Error(
      `Lifecycle stage "${stageDef.id}" references unknown factory-core lane "${stageDef.workflowLane}"`,
    );
  }
}

export const FACTORY_LIFECYCLE_STAGES: readonly FactoryLifecycleStageDef[] =
  Object.freeze(RAW_LIFECYCLE_STAGES);

const PR_PIPELINE_SUB_STAGES: ReadonlySet<string> = new Set([
  ...DEFAULT_PR_STAGE_ORDER,
  "merge-risk",
]);

const WORKFLOW_LANE_TO_STAGE: ReadonlyMap<string, FactoryLifecycleStageId> =
  new Map(FACTORY_LIFECYCLE_STAGES.map((def) => [def.workflowLane, def.id]));

const STAGE_IDS: ReadonlySet<string> = new Set(
  FACTORY_LIFECYCLE_STAGES.map((def) => def.id),
);

const SUCCESS_STATUSES: ReadonlySet<string> = new Set([
  "success",
  "ok",
  "passed",
]);
const FAILURE_STATUSES: ReadonlySet<string> = new Set([
  "failure",
  "failed",
  "error",
  "timeout",
  "timed_out",
  "timed-out",
]);
const CANCELLED_STATUSES: ReadonlySet<string> = new Set([
  "cancellation",
  "cancelled",
  "canceled",
]);
const SKIP_STATUSES: ReadonlySet<string> = new Set(["skip", "skipped"]);

/**
 * Resolve a trace span's `(stage, lane)` pair to one of the 7 canonical lifecycle stages.
 */
export function resolveLifecycleStageId(
  stage: string,
  lane: string,
): FactoryLifecycleStageId | null {
  const normStage = stage.trim().toLowerCase();
  const normLane = lane.trim().toLowerCase();

  if (STAGE_IDS.has(normStage)) {
    return normStage as FactoryLifecycleStageId;
  }
  const byLaneWorkflow = WORKFLOW_LANE_TO_STAGE.get(normLane);
  if (byLaneWorkflow) return byLaneWorkflow;
  const byStageWorkflow = WORKFLOW_LANE_TO_STAGE.get(normStage);
  if (byStageWorkflow) return byStageWorkflow;

  if (STAGE_IDS.has(normLane)) {
    return normLane as FactoryLifecycleStageId;
  }
  if (
    PR_PIPELINE_SUB_STAGES.has(normStage) ||
    PR_PIPELINE_SUB_STAGES.has(normLane)
  ) {
    return "pr-pipeline";
  }
  if (normStage === "triage" || normLane === "triage") return "intake";
  if (normStage.startsWith("dossier") || normLane.startsWith("dossier")) {
    return "dossier";
  }
  if (normStage === "implement" || normLane === "resolve-issue") return "work";
  if (
    normStage === "simplify" ||
    normLane === "simplify" ||
    normLane === "replenish"
  ) {
    return "sweep";
  }
  return null;
}

export interface StageMetricsSummary {
  readonly id: FactoryLifecycleStageId;
  readonly workflowLane: string;
  readonly label: string;
  readonly order: number;
  readonly spanCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly cancelledCount: number;
  readonly skipCount: number;
  readonly avgDurationMs: number | null;
  readonly p90DurationMs: number | null;
  readonly durationsMs: readonly number[];
  readonly fleetSignal: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
}

function countReposEnablingStage(
  stageId: FactoryLifecycleStageId,
  conventions: readonly RepoConventionSummary[],
): number {
  let count = 0;
  for (const repo of conventions) {
    if (!repo.hasFactoryConfig) continue;
    const enabled = new Set(repo.enabledStages);
    if (stageId === "pr-pipeline") {
      if (
        enabled.has("code-review") ||
        enabled.has("security-review") ||
        enabled.has("merge-risk") ||
        enabled.has("spec-verify")
      ) {
        count += 1;
      }
    } else if (enabled.has(stageId)) {
      count += 1;
    }
  }
  return count;
}

function buildFleetSignal(
  stageId: FactoryLifecycleStageId,
  status: FleetStatusReport,
  kpiRollup: KpiRollup,
  conventions: readonly RepoConventionSummary[] = [],
): string {
  const totalOpenReadyIssues = status.repositories.reduce(
    (sum, r) => sum + r.openReadyIssues,
    0,
  );
  const activeWip = status.repositories.reduce(
    (sum, r) => sum + r.activeWipSlots,
    0,
  );
  const maxWip = status.repositories.reduce(
    (sum, r) => sum + r.maxConcurrent,
    0,
  );
  const configuredCount = conventions.filter((c) => c.hasFactoryConfig).length;
  const coverage =
    configuredCount > 0
      ? ` (${countReposEnablingStage(stageId, conventions)}/${configuredCount} repos)`
      : "";

  switch (stageId) {
    case "intake":
      return `${totalOpenReadyIssues} ready issues${coverage}`;
    case "dossier":
      return `${status.summary.repoCount} repos tracked${coverage}`;
    case "work":
      return maxWip > 0
        ? `${activeWip}/${maxWip} PRs / limit${coverage}`
        : `0 PRs / limit${coverage}`;
    case "pr-pipeline":
      return `${status.summary.totalPrs} open PRs${coverage}`;
    case "unblock":
      return `${status.summary.blockedPrs} blocked, ${status.summary.ciRegressions} CI reg${coverage}`;
    case "merge":
      return `${status.summary.readyPrs} ready, ${kpiRollup.autonomousMerge.totalMerges} merged${coverage}`;
    case "sweep":
      return `${kpiRollup.workflowSkipRepeat.totalRuns} total runs${coverage}`;
  }
}

/**
 * Aggregate correlated trace spans and fleet status into ordered 7-stage lifecycle summaries.
 */
export function summarizeLifecycleStages(
  traces: TraceQueryReport,
  status: FleetStatusReport,
  kpiRollup: KpiRollup,
  repoConventions: readonly RepoConventionSummary[] = [],
): readonly StageMetricsSummary[] {
  const buckets = new Map<
    FactoryLifecycleStageId,
    {
      spanCount: number;
      successCount: number;
      failureCount: number;
      cancelledCount: number;
      skipCount: number;
      otherNonSuccessCount: number;
      durationsMs: number[];
    }
  >();

  for (const def of FACTORY_LIFECYCLE_STAGES) {
    buckets.set(def.id, {
      spanCount: 0,
      successCount: 0,
      failureCount: 0,
      cancelledCount: 0,
      skipCount: 0,
      otherNonSuccessCount: 0,
      durationsMs: [],
    });
  }

  for (const trace of traces.traces) {
    for (const span of trace.spans) {
      const stageId = resolveLifecycleStageId(span.stage, span.lane);
      if (!stageId) continue;
      const bucket = buckets.get(stageId);
      if (!bucket) continue;
      bucket.spanCount += 1;
      const st = span.status.trim().toLowerCase();
      if (SUCCESS_STATUSES.has(st)) {
        bucket.successCount += 1;
      } else if (FAILURE_STATUSES.has(st)) {
        bucket.failureCount += 1;
      } else if (CANCELLED_STATUSES.has(st)) {
        bucket.cancelledCount += 1;
      } else if (SKIP_STATUSES.has(st)) {
        bucket.skipCount += 1;
      } else {
        bucket.otherNonSuccessCount += 1;
      }
      if (
        typeof span.durationMs === "number" &&
        Number.isFinite(span.durationMs) &&
        span.durationMs > 0
      ) {
        bucket.durationsMs.push(span.durationMs);
      }
    }
  }

  return Object.freeze(
    FACTORY_LIFECYCLE_STAGES.map((def) => {
      const bucket = buckets.get(def.id);
      const spanCount = bucket?.spanCount ?? 0;
      const successCount = bucket?.successCount ?? 0;
      const failureCount = bucket?.failureCount ?? 0;
      const cancelledCount = bucket?.cancelledCount ?? 0;
      const skipCount = bucket?.skipCount ?? 0;
      const otherNonSuccessCount = bucket?.otherNonSuccessCount ?? 0;
      const durations = bucket?.durationsMs ?? [];
      const avgDurationMs =
        durations.length > 0
          ? Math.round(
              durations.reduce((sum, val) => sum + val, 0) / durations.length,
            )
          : null;
      const p90DurationMs = computePercentile(durations, 90);

      let tone: StageMetricsSummary["tone"] = "neutral";
      const failureRate = spanCount > 0 ? failureCount / spanCount : 0;
      if (failureCount > 0 && failureRate >= 0.15) {
        tone = "danger";
      } else if (
        failureCount > 0 ||
        (def.id === "unblock" &&
          (status.summary.blockedPrs > 0 ||
            status.summary.ciRegressions > 0)) ||
        cancelledCount > 0 ||
        skipCount > 0 ||
        otherNonSuccessCount > 0
      ) {
        tone = "warn";
      } else if (successCount > 0) {
        tone = "ok";
      }

      return Object.freeze({
        id: def.id,
        workflowLane: def.workflowLane,
        label: def.label,
        order: def.order,
        spanCount,
        successCount,
        failureCount,
        cancelledCount,
        skipCount,
        avgDurationMs,
        p90DurationMs,
        durationsMs: Object.freeze([...durations]),
        fleetSignal: buildFleetSignal(
          def.id,
          status,
          kpiRollup,
          repoConventions,
        ),
        tone,
      });
    }),
  );
}
