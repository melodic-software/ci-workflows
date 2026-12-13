/**
 * Pure GitHub Actions workflow run, artifact record, closed PR, and open PR CI-hold
 * event mappers for `slices/daemon/telemetry-collector.ts`.
 */

import {
  buildFactorySpanAttributes,
  buildOtlpSpanRecord,
  deriveTraceContext,
} from "@melodic-software/factory-core";
import {
  extractExecutionDurationMs,
  extractQueueWaitMs,
  extractWorkflowRunTiming,
} from "./artifact-timing.ts";
import {
  isMergeQueueEvictionConclusion,
  isMergeQueueGateWorkflow,
  MERGE_QUEUE_NON_GATING_WORKFLOWS,
} from "./merge-queue-gates.ts";
import {
  buildSnapshotPrCiHoldEvents,
  mapClosedPrsToEvents,
} from "./pr-event-mappers.ts";

export {
  buildSnapshotPrCiHoldEvents,
  isMergeQueueGateWorkflow,
  MERGE_QUEUE_NON_GATING_WORKFLOWS,
  mapClosedPrsToEvents,
};

const NANOS_PER_MS = 1_000_000n;

export const FACTORY_WORKFLOW_MAP: Readonly<
  Record<string, { readonly stage: string; readonly lane: string }>
> = Object.freeze({
  "factory-intake": Object.freeze({ stage: "intake", lane: "factory-intake" }),
  "factory-dossier": Object.freeze({
    stage: "dossier",
    lane: "factory-dossier",
  }),
  "factory-work-hosted": Object.freeze({
    stage: "work",
    lane: "factory-work-hosted",
  }),
  "factory-work": Object.freeze({ stage: "work", lane: "factory-work" }),
  "factory-pr-pipeline": Object.freeze({
    stage: "pr-pipeline",
    lane: "factory-pr-pipeline",
  }),
  "factory-pr-pipeline-unblock": Object.freeze({
    stage: "unblock",
    lane: "factory-pr-pipeline-unblock",
  }),
  "factory-pr-pipeline-merge": Object.freeze({
    stage: "merge",
    lane: "factory-pr-pipeline-merge",
  }),
  "factory-sweep": Object.freeze({ stage: "sweep", lane: "factory-sweep" }),
});

export const AI_WORKFLOW_MAP: Readonly<
  Record<
    string,
    {
      readonly stage: string;
      readonly lane: string;
      readonly category: "evals" | "maintenance";
    }
  >
> = Object.freeze({
  "pr-run-plugin-evals": Object.freeze({
    stage: "evals",
    lane: "pr-run-plugin-evals",
    category: "evals" as const,
  }),
  "upstream-apply-changelog": Object.freeze({
    stage: "maintenance",
    lane: "upstream-apply-changelog",
    category: "maintenance" as const,
  }),
  "post-merge-test-mutation": Object.freeze({
    stage: "maintenance",
    lane: "post-merge-test-mutation",
    category: "maintenance" as const,
  }),
  "maintenance-tidy-code-upkeep": Object.freeze({
    stage: "maintenance",
    lane: "maintenance-tidy-code-upkeep",
    category: "maintenance" as const,
  }),
  "maintenance-scan-architecture": Object.freeze({
    stage: "maintenance",
    lane: "maintenance-scan-architecture",
    category: "maintenance" as const,
  }),
  "maintenance-measure-skill-edit": Object.freeze({
    stage: "maintenance",
    lane: "maintenance-measure-skill-edit",
    category: "maintenance" as const,
  }),
});

const PERF_CHECK_WORKFLOWS = new Set(["pr-require-checks", "factory-checks"]);

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function extractWorkflowStem(run: Record<string, unknown>): string {
  if (typeof run.path === "string" && run.path.trim() !== "") {
    const base = run.path.trim().split("/").pop() ?? "";
    const stem = base.replace(/\.ya?ml$/iu, "").toLowerCase();
    if (stem) return stem;
  }
  if (typeof run.name === "string" && run.name.trim() !== "") {
    return run.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "");
  }
  return "";
}

function mapConclusion(conclusion: unknown): {
  readonly outcome: "success" | "failure" | "timeout" | "skip" | "cancellation";
  readonly taskResult: "success" | "failure" | "skipped" | "cancelled";
  readonly skipped: boolean;
} {
  const norm =
    typeof conclusion === "string" ? conclusion.trim().toLowerCase() : "";
  if (norm === "success")
    return { outcome: "success", taskResult: "success", skipped: false };
  if (norm === "skipped" || norm === "neutral")
    return { outcome: "skip", taskResult: "skipped", skipped: true };
  if (norm === "cancelled")
    return { outcome: "cancellation", taskResult: "cancelled", skipped: false };
  if (norm === "timed_out")
    return { outcome: "timeout", taskResult: "failure", skipped: false };
  return { outcome: "failure", taskResult: "failure", skipped: false };
}

function extractEntityFromRun(
  run: Record<string, unknown>,
  stage: string,
  repoKey: string,
) {
  const prs = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  for (const prEntry of prs) {
    const pr = asRecord(prEntry);
    if (typeof pr?.number === "number" && Number.isFinite(pr.number)) {
      return {
        entityKind: "pr",
        entityId: String(pr.number),
        correlateEntity: true,
      };
    }
  }
  const branch = typeof run.head_branch === "string" ? run.head_branch : "";
  const title = typeof run.display_title === "string" ? run.display_title : "";
  const match =
    /(?:issue[-/]|#)(\d+)\b/iu.exec(branch) ?? /#(\d+)\b/u.exec(title);
  if (match?.[1]) {
    const kind =
      stage === "pr-pipeline" || stage === "unblock" || stage === "merge"
        ? "pr"
        : "issue";
    return { entityKind: kind, entityId: match[1], correlateEntity: true };
  }
  return {
    entityKind: stage === "sweep" ? "sweep" : "repo",
    entityId: repoKey,
    correlateEntity: false,
  };
}

interface SyntheticRunSpanInput {
  readonly run: Record<string, unknown>;
  readonly mapped: { readonly stage: string; readonly lane: string };
  readonly repoKey: string;
  readonly result: ReturnType<typeof mapConclusion>;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly observedAt: string;
}

function buildSyntheticRunSpan(input: SyntheticRunSpanInput) {
  const { run, mapped, repoKey, result, startMs, endMs, observedAt } = input;
  const runId = run.id as number;
  const entity = extractEntityFromRun(run, mapped.stage, repoKey);
  const attempt =
    typeof run.run_attempt === "number" && run.run_attempt >= 1
      ? run.run_attempt
      : 1;
  const ctx = deriveTraceContext({
    runId: `${repoKey}:${runId}`,
    runAttempt: attempt,
    stage: mapped.stage,
    lane: mapped.lane,
    ...(entity.correlateEntity
      ? {
          entityKind: entity.entityKind,
          entityId: `${repoKey}#${entity.entityId}`,
        }
      : {}),
  });
  const effEndMs = endMs ?? Date.parse(observedAt);
  const effStartMs =
    startMs !== null && startMs <= effEndMs ? startMs : effEndMs;
  return buildOtlpSpanRecord({
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    name: `${mapped.lane} (${repoKey})`,
    startTimeUnixNano: String(
      BigInt(Math.max(0, Math.round(effStartMs))) * NANOS_PER_MS,
    ),
    endTimeUnixNano: String(
      BigInt(Math.max(0, Math.round(effEndMs))) * NANOS_PER_MS,
    ),
    status:
      result.outcome === "failure" || result.outcome === "timeout"
        ? "error"
        : "ok",
    attributes: buildFactorySpanAttributes({
      pipelineName: mapped.lane,
      taskName: mapped.lane,
      runId,
      taskResult: result.taskResult,
      stage: mapped.stage,
      entityKind: entity.entityKind,
      entityId: entity.entityId,
    }),
  });
}

/**
 * Map GitHub Actions workflow runs into canonical KPI events and synthetic OTLP spans
 * when no richer OTel artifact exists for a given `runId`.
 */
export function mapWorkflowRunsToEvents(
  runs: readonly Record<string, unknown>[],
  repoKey: string,
  artifactSpanRunIds: ReadonlySet<string>,
  artifactLaneOutcomeRunIds: ReadonlySet<string>,
  observedAt: string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const run of runs) {
    if (!run || typeof run !== "object") continue;
    const runId = typeof run.id === "number" ? run.id : null;
    if (runId === null) continue;
    const status =
      typeof run.status === "string" ? run.status.toLowerCase() : "";
    const { startMs, endMs, durationMs } = extractWorkflowRunTiming(run);
    const execDurationMs = extractExecutionDurationMs(run);
    const queueWaitMs = extractQueueWaitMs(run);
    const recordedAt =
      typeof run.updated_at === "string" && run.updated_at
        ? run.updated_at
        : observedAt;
    const stem = extractWorkflowStem(run);

    if (run.event === "merge_group" && isMergeQueueGateWorkflow(stem)) {
      out.push(
        Object.freeze({
          kind: "merge-queue",
          repository: repoKey,
          runId,
          workflow: stem,
          enqueued: true,
          evicted: isMergeQueueEvictionConclusion(run.conclusion),
          ...(durationMs !== null && status === "completed"
            ? { residencyMs: durationMs }
            : {}),
          recordedAt,
        }),
      );
    }

    const htmlUrl =
      typeof run.html_url === "string"
        ? run.html_url.trim() || undefined
        : undefined;
    const runName =
      typeof run.name === "string" ? run.name.trim() || undefined : undefined;

    if (status !== "completed") continue;
    const result = mapConclusion(run.conclusion);
    if (!result.skipped && queueWaitMs !== null) {
      out.push(
        Object.freeze({
          kind: "runner-queue-wait",
          repository: repoKey,
          runId,
          workflow: stem || "default",
          ...(runName ? { name: runName } : {}),
          ...(htmlUrl ? { url: htmlUrl } : {}),
          queueWaitMs,
          ...(execDurationMs !== null ? { execDurationMs } : {}),
          recordedAt,
        }),
      );
    }
    if (
      PERF_CHECK_WORKFLOWS.has(stem) &&
      execDurationMs !== null &&
      (execDurationMs > 0 || !result.skipped)
    ) {
      out.push(
        Object.freeze({
          kind: "perf-check",
          repository: repoKey,
          runId,
          workflow: stem,
          ...(runName ? { name: runName } : {}),
          ...(htmlUrl ? { url: htmlUrl } : {}),
          durationMs: execDurationMs,
          execDurationMs,
          ...(queueWaitMs !== null ? { queueWaitMs } : {}),
          recordedAt,
        }),
      );
    }
    const mapped = FACTORY_WORKFLOW_MAP[stem] ?? AI_WORKFLOW_MAP[stem];
    if (!mapped) continue;
    const spendCategory = "category" in mapped ? mapped.category : undefined;

    const runIdStr = String(runId);
    if (!artifactLaneOutcomeRunIds.has(runIdStr)) {
      out.push(
        Object.freeze({
          kind: "workflow-run",
          repository: repoKey,
          lane: mapped.lane,
          stage: mapped.stage,
          ...(spendCategory ? { spendCategory } : {}),
          ...(runName ? { name: runName } : {}),
          ...(htmlUrl ? { url: htmlUrl } : {}),
          outcome: result.outcome,
          skipped: result.skipped,
          runId,
          ...(execDurationMs !== null && (execDurationMs > 0 || !result.skipped)
            ? { durationMs: execDurationMs, execDurationMs }
            : {}),
          ...(queueWaitMs !== null ? { queueWaitMs } : {}),
          recordedAt,
        }),
      );
    }
    if (!artifactSpanRunIds.has(runIdStr)) {
      out.push(
        buildSyntheticRunSpan({
          run,
          mapped,
          repoKey,
          result,
          startMs,
          endMs,
          observedAt,
        }),
      );
    }
  }
  return out;
}
