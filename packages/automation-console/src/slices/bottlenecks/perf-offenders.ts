/**
 * Pure helpers for blocked-PR reason deduplication and micro perf-budget offender ranking.
 * Zero I/O.
 */

import { computePercentile } from "../../shared/kpi-rollup.ts";
import { selectPerfBudgetEvents } from "../../shared/perf-budget-dedupe.ts";
import type {
  PerfBudgetOffender,
  RunnerQueueWaitSummary,
} from "../../shared/types.ts";

export const MAX_PERF_BUDGET_OFFENDERS = 10;
export const RUNNER_QUEUE_WAIT_THRESHOLD_MS = 300_000;

function firstNonEmptyString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim() !== "") {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * Collapse repeated blocked-PR reasons while preserving first-seen order,
 * e.g. `["CI Status failed", "CI Status failed"]` -> `"CI Status failed (x2)"`.
 */
export function collapseDuplicateReasons(reasons: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const reason of reasons) {
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [reason, count] of counts) {
    parts.push(count > 1 ? `${reason} (x${count})` : reason);
  }
  return parts.join("; ");
}

const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

function synthesizeGitHubRunUrl(
  repository: string,
  runId: unknown,
): string | undefined {
  if (!REPO_SLUG_PATTERN.test(repository)) return undefined;
  const idStr =
    typeof runId === "number" && Number.isFinite(runId) && runId > 0
      ? String(Math.trunc(runId))
      : typeof runId === "string" && /^\d+$/u.test(runId.trim())
        ? runId.trim()
        : null;
  return idStr
    ? `https://github.com/${repository}/actions/runs/${idStr}`
    : undefined;
}

/**
 * Extract the top N slowest perf-budget breaching checks/jobs (`durationMs > budgetMs`)
 * from telemetry events and determine their aggregated repository scope.
 */
export function extractPerfBudgetOffenders(
  events: readonly Record<string, unknown>[],
  defaultBudgetMs: number,
  maxOffenders = MAX_PERF_BUDGET_OFFENDERS,
): {
  readonly repository: string;
  readonly topOffenders: readonly PerfBudgetOffender[];
} {
  const candidates: PerfBudgetOffender[] = [];
  const breachRepos = new Set<string>();

  for (const ev of selectPerfBudgetEvents(events)) {
    const kind = typeof ev.kind === "string" ? ev.kind : "";
    const durationMs =
      typeof ev.durationMs === "number" &&
      Number.isFinite(ev.durationMs) &&
      ev.durationMs >= 0
        ? ev.durationMs
        : null;
    if (durationMs === null) continue;

    const eventBudgetMs =
      kind === "perf-check" &&
      typeof ev.budgetMs === "number" &&
      Number.isFinite(ev.budgetMs) &&
      ev.budgetMs > 0
        ? ev.budgetMs
        : defaultBudgetMs;
    if (durationMs <= eventBudgetMs) continue;

    const job =
      firstNonEmptyString(ev, [
        "jobName",
        "job",
        "checkName",
        "name",
        "workflow",
        "lane",
        "stage",
      ]) ?? "unknown-check";
    const repository =
      firstNonEmptyString(ev, ["repository", "repo"]) ?? "unknown";
    const explicitUrl = firstNonEmptyString(ev, [
      "url",
      "htmlUrl",
      "html_url",
      "runUrl",
      "checkUrl",
    ]);
    const url = explicitUrl ?? synthesizeGitHubRunUrl(repository, ev.runId);

    if (repository !== "unknown") {
      breachRepos.add(repository);
    }
    candidates.push(
      Object.freeze({
        job,
        repository,
        durationMs,
        ...(eventBudgetMs !== defaultBudgetMs
          ? { budgetMs: eventBudgetMs }
          : {}),
        ...(url !== undefined ? { url } : {}),
      }),
    );
  }

  candidates.sort(
    (a, b) =>
      b.durationMs - a.durationMs ||
      a.repository.localeCompare(b.repository) ||
      a.job.localeCompare(b.job),
  );

  const repository =
    breachRepos.size === 1 ? ([...breachRepos][0] ?? "fleet") : "fleet";

  return Object.freeze({
    repository,
    topOffenders: Object.freeze(candidates.slice(0, Math.max(0, maxOffenders))),
  });
}

const QUEUE_WAIT_EVENT_KINDS = new Set([
  "runner-queue-wait",
  "perf-check",
  "workflow-run",
]);

interface QueueWaitSample {
  readonly job: string;
  readonly repository: string;
  readonly queueWaitMs: number;
  readonly url?: string;
  readonly priority: number;
}

/**
 * Aggregate runner queue-wait telemetry (`created_at -> run_started_at`) separately
 * from job execution time, flagging sustained runner queue wait above `thresholdMs` (default 5m).
 */
export function analyzeRunnerQueueWait(
  events: readonly Record<string, unknown>[],
  thresholdMs = RUNNER_QUEUE_WAIT_THRESHOLD_MS,
  maxOffenders = MAX_PERF_BUDGET_OFFENDERS,
): {
  readonly summary: RunnerQueueWaitSummary;
  readonly repository: string;
  readonly topOffenders: readonly PerfBudgetOffender[];
} {
  const dedupedByRun = new Map<string, QueueWaitSample>();
  const unkeyed: QueueWaitSample[] = [];

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const kind = typeof ev.kind === "string" ? ev.kind : "";
    if (!QUEUE_WAIT_EVENT_KINDS.has(kind)) continue;
    const queueWaitMs =
      typeof ev.queueWaitMs === "number" &&
      Number.isFinite(ev.queueWaitMs) &&
      ev.queueWaitMs >= 0
        ? ev.queueWaitMs
        : null;
    if (queueWaitMs === null) continue;

    const job =
      firstNonEmptyString(ev, ["name", "workflow", "job", "lane", "stage"]) ??
      "workflow-run";
    const repository =
      firstNonEmptyString(ev, ["repository", "repo"]) ?? "unknown";
    const url = firstNonEmptyString(ev, [
      "url",
      "htmlUrl",
      "html_url",
      "runUrl",
    ]);
    const priority =
      (kind === "runner-queue-wait" ? 4 : 0) +
      (repository !== "unknown" ? 2 : 0) +
      (url !== undefined ? 1 : 0);
    const sample: QueueWaitSample = {
      job,
      repository,
      queueWaitMs,
      ...(url !== undefined ? { url } : {}),
      priority,
    };

    const rawRunId = ev.runId;
    const runKey =
      typeof rawRunId === "number" ||
      (typeof rawRunId === "string" && rawRunId.trim() !== "")
        ? `${repository}:${String(rawRunId).trim()}`
        : null;
    if (runKey !== null) {
      const prev = dedupedByRun.get(runKey);
      if (!prev || sample.priority > prev.priority) {
        dedupedByRun.set(runKey, sample);
      }
    } else {
      unkeyed.push(sample);
    }
  }

  const samples = [...dedupedByRun.values(), ...unkeyed];
  const waits = samples.map((s) => s.queueWaitMs);
  const p50Ms = computePercentile(waits, 50);
  const p95Ms = computePercentile(waits, 95);
  const maxMs = waits.length > 0 ? Math.max(...waits) : null;

  const breaching: PerfBudgetOffender[] = [];
  const breachRepos = new Set<string>();
  for (const s of samples) {
    if (s.queueWaitMs <= thresholdMs) continue;
    if (s.repository !== "unknown") breachRepos.add(s.repository);
    breaching.push(
      Object.freeze({
        job: s.job,
        repository: s.repository,
        durationMs: s.queueWaitMs,
        ...(s.url !== undefined ? { url: s.url } : {}),
      }),
    );
  }
  breaching.sort(
    (a, b) =>
      b.durationMs - a.durationMs ||
      a.repository.localeCompare(b.repository) ||
      a.job.localeCompare(b.job),
  );

  const breachCount = breaching.length;
  const breachRate = samples.length > 0 ? breachCount / samples.length : 0;
  const sustained =
    (breachCount >= 2 &&
      ((p95Ms !== null && p95Ms > thresholdMs) || breachRate >= 0.02)) ||
    (samples.length > 0 && p50Ms !== null && p50Ms > thresholdMs);
  const repository =
    breachRepos.size === 1 ? ([...breachRepos][0] ?? "fleet") : "fleet";

  return Object.freeze({
    summary: Object.freeze({
      sampleCount: samples.length,
      breachCount,
      p50Ms,
      p95Ms,
      maxMs,
      thresholdMs,
      sustained,
    }),
    repository,
    topOffenders: Object.freeze(breaching.slice(0, Math.max(0, maxOffenders))),
  });
}
