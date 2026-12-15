/**
 * Pure GitHub Actions workflow run, artifact record, closed PR, and open PR CI-hold
 * event mappers for `slices/daemon/telemetry-collector.ts`.
 */

import {
  buildAutomationSpanAttributes,
  buildOtlpSpanRecord,
  deriveTraceContext,
  inferWorkTypeForStage,
} from "@melodic-software/automation-core";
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
import {
  AI_WORKFLOW_MAP,
  AUTOMATION_WORKFLOW_MAP,
} from "./workflow-taxonomy.ts";

export {
  AI_WORKFLOW_MAP,
  AUTOMATION_WORKFLOW_MAP,
  buildSnapshotPrCiHoldEvents,
  isMergeQueueGateWorkflow,
  MERGE_QUEUE_NON_GATING_WORKFLOWS,
  mapClosedPrsToEvents,
};

const NANOS_PER_MS = 1_000_000n;

const PERF_CHECK_WORKFLOWS = new Set(["pr-require-checks", "run-checks"]);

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
  readonly mapped: {
    readonly stage: string;
    readonly lane: string;
    readonly capability?: string;
  };
  readonly repoKey: string;
  readonly result: ReturnType<typeof mapConclusion>;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly observedAt: string;
}

function mapOutcomeToSpanStatus(
  outcome: ReturnType<typeof mapConclusion>["outcome"],
): "pass" | "fail" | "skip" | "cancelled" {
  if (outcome === "success") return "pass";
  if (outcome === "skip") return "skip";
  if (outcome === "cancellation") return "cancelled";
  return "fail";
}

function buildSyntheticRunSpan(input: SyntheticRunSpanInput) {
  const { run, mapped, repoKey, result, startMs, endMs, observedAt } = input;
  const runId = run.id as number;
  const entity = extractEntityFromRun(run, mapped.stage, repoKey);
  const attempt =
    typeof run.run_attempt === "number" && run.run_attempt >= 1
      ? run.run_attempt
      : 1;
  const spanCtx = deriveTraceContext({
    runId: `${repoKey}:${runId}`,
    runAttempt: attempt,
    stage: `${mapped.stage}:${mapped.lane}`,
  });
  const traceId = entity.correlateEntity
    ? deriveTraceContext({
        runId: `${repoKey}#${entity.entityKind}#${entity.entityId}`,
        runAttempt: 1,
        stage: "lifecycle",
      }).traceId
    : spanCtx.traceId;
  const traceparent = `00-${traceId}-${spanCtx.spanId}-${spanCtx.traceFlags}`;
  const effEndMs = endMs ?? Date.parse(observedAt);
  const effStartMs =
    startMs !== null && startMs <= effEndMs ? startMs : effEndMs;
  const durationMs = Math.max(0, Math.round(effEndMs - effStartMs));
  const capability = mapped.capability ?? mapped.lane;
  const baseAttrs = buildAutomationSpanAttributes({
    capability,
    stage: mapped.stage,
    harness: "claude-code",
    provider: "anthropic",
    workType: inferWorkTypeForStage(capability),
    capabilityTier: "balanced",
    routingEnforcement: "catalog-enforced",
    stopReason:
      result.outcome === "failure" || result.outcome === "timeout"
        ? "unknown-error"
        : "completed",
    status: mapOutcomeToSpanStatus(result.outcome),
    runId: String(runId),
    model: "unknown",
    turnsUsed: 0,
    durationMs,
    inputTokens: 0,
    outputTokens: 0,
  });
  return buildOtlpSpanRecord({
    traceparent,
    spanName: `${mapped.lane} (${repoKey})`,
    startTimeUnixNano: String(
      BigInt(Math.max(0, Math.round(effStartMs))) * NANOS_PER_MS,
    ),
    endTimeUnixNano: String(
      BigInt(Math.max(0, Math.round(effEndMs))) * NANOS_PER_MS,
    ),
    statusCode:
      result.outcome === "failure" || result.outcome === "timeout"
        ? "ERROR"
        : "OK",
    attributes: Object.freeze({
      ...baseAttrs,
      "automation.entity.kind": entity.entityKind,
      "automation.entity.id": entity.entityId,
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
    const mapped = AUTOMATION_WORKFLOW_MAP[stem] ?? AI_WORKFLOW_MAP[stem];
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
        }) as unknown as Record<string, unknown>,
      );
    }
  }
  return out;
}
