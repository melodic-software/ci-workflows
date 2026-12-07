/**
 * Pure helpers for blocked-PR reason deduplication and micro perf-budget offender ranking.
 * Zero I/O.
 */

import type { PerfBudgetOffender } from "../../shared/types.ts";

export const MAX_PERF_BUDGET_OFFENDERS = 10;

const PERF_EVENT_KINDS = new Set([
  "perf-check",
  "workflow-run",
  "lane-outcome",
]);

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

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const kind = typeof ev.kind === "string" ? ev.kind : "";
    if (!PERF_EVENT_KINDS.has(kind)) continue;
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
    const url = firstNonEmptyString(ev, [
      "url",
      "htmlUrl",
      "html_url",
      "runUrl",
      "checkUrl",
    ]);

    if (repository !== "unknown") {
      breachRepos.add(repository);
    }
    candidates.push(
      Object.freeze({
        job,
        repository,
        durationMs,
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
