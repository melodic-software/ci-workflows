/**
 * Default-branch (`main`) CI run extraction and 7-day red-interval duration calculator.
 * Preserves pre-window failure state across the 7-day boundary and fails closed (`null`)
 * when 7-day run history coverage is incomplete.
 */

import type {
  MainRedInterval,
  RepoMainRedBreakdown,
} from "../../shared/types.ts";
import { parseIsoMs } from "./artifact-timing.ts";
import {
  AUTOMATION_WORKFLOW_MAP,
  extractWorkflowStem,
} from "./telemetry-mappers.ts";

export const MAIN_RED_WINDOW_MS = 7 * 86_400_000;
export const MAIN_BRANCH_RUNS_PER_PAGE = 100;

const MAIN_CI_WORKFLOW_STEMS = new Set([
  "pr-require-checks",
  "run-checks",
  "ci",
  "ci-status",
  "build",
  "test",
]);

const NON_MAIN_CI_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
  "merge_group",
  "issues",
  "issue_comment",
  "workflow_dispatch",
  "release",
]);

const QUALIFYING_CONCLUSIONS = new Set(["success", "failure", "timed_out"]);

function isExcludedWorkflowStem(stem: string): boolean {
  if (!stem) return false;
  if (stem in AUTOMATION_WORKFLOW_MAP) return true;
  return (
    stem.startsWith("maintenance-") ||
    stem.startsWith("release-") ||
    stem.startsWith("dependabot")
  );
}

function resolveRunRecordedAt(
  run: Record<string, unknown>,
  fallbackIso: string,
): string {
  for (const candidate of [
    run.updated_at,
    run.run_started_at,
    run.created_at,
  ]) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate.trim();
    }
  }
  return fallbackIso;
}

/**
 * Determine whether a single page of completed default-branch runs reaches back
 * to or beyond the 7-day window boundary. A full page (`>= pageSize`) whose oldest
 * run is still newer than `windowStartMs` has incomplete 7-day coverage.
 */
export function hasCompleteMainWindowCoverage(
  runs: readonly Record<string, unknown>[],
  observedAt: string,
  pageSize = MAIN_BRANCH_RUNS_PER_PAGE,
): boolean {
  if (runs.length < pageSize) return true;
  const observedAtMs = parseIsoMs(observedAt) ?? Date.now();
  const windowStartMs = observedAtMs - MAIN_RED_WINDOW_MS;
  let oldestMs: number | null = null;
  for (const run of runs) {
    if (!run || typeof run !== "object") continue;
    const ts = parseIsoMs(
      run.updated_at ?? run.run_started_at ?? run.created_at,
    );
    if (ts !== null && (oldestMs === null || ts < oldestMs)) {
      oldestMs = ts;
    }
  }
  return oldestMs !== null && oldestMs <= windowStartMs;
}

/**
 * Build a coverage marker event so `computeMainRedDurationMs` fails closed (`null`)
 * when a repository's 7-day main-branch run history is incomplete.
 */
export function buildMainBranchCoverageEvent(
  repoKey: string,
  defaultBranch: string,
  complete: boolean,
  observedAt: string,
): Record<string, unknown> {
  return Object.freeze({
    kind: "main-branch-ci-coverage",
    repository: repoKey,
    branch: defaultBranch.trim() || "main",
    complete,
    recordedAt: observedAt,
  });
}

/**
 * Filter completed default-branch CI runs into canonical `main-branch-ci` events.
 */
export function extractMainBranchCiEvents(
  runs: readonly Record<string, unknown>[],
  repoKey: string,
  defaultBranch: string,
  observedAt: string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const targetBranch = defaultBranch.trim() || "main";

  for (const run of runs) {
    if (!run || typeof run !== "object") continue;
    const status =
      typeof run.status === "string" ? run.status.trim().toLowerCase() : "";
    if (status !== "completed") continue;

    const headBranch =
      typeof run.head_branch === "string" ? run.head_branch.trim() : "";
    if (headBranch !== targetBranch) continue;

    const conclusion =
      typeof run.conclusion === "string"
        ? run.conclusion.trim().toLowerCase()
        : "";
    if (!QUALIFYING_CONCLUSIONS.has(conclusion)) continue;

    const stem = extractWorkflowStem(run);
    if (isExcludedWorkflowStem(stem)) continue;

    const event =
      typeof run.event === "string" ? run.event.trim().toLowerCase() : "";
    const isPushCi = event === "push";
    const isNamedMainCi =
      MAIN_CI_WORKFLOW_STEMS.has(stem) &&
      (event === "" || !NON_MAIN_CI_EVENTS.has(event));
    if (!isPushCi && !isNamedMainCi) continue;

    out.push(
      Object.freeze({
        kind: "main-branch-ci",
        repository: repoKey,
        workflow: stem || "default",
        branch: targetBranch,
        conclusion,
        ...(typeof run.id === "number" ? { runId: run.id } : {}),
        recordedAt: resolveRunRecordedAt(run, observedAt),
      }),
    );
  }
  return out;
}

interface MainCiPoint {
  readonly ts: number;
  readonly runId: number;
  readonly failed: boolean;
}

export interface MainRedBreakdownResult {
  readonly mainRedDurationMs: number | null;
  readonly mainRedByRepo: readonly RepoMainRedBreakdown[];
}

function mergeRedIntervals(intervals: readonly (readonly [number, number])[]): {
  readonly durationMs: number;
  readonly intervals: readonly MainRedInterval[];
} {
  if (intervals.length === 0) {
    return { durationMs: 0, intervals: Object.freeze([]) };
  }
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: MainRedInterval[] = [];
  let total = 0;
  let curStart = sorted[0]?.[0] ?? 0;
  let curEnd = sorted[0]?.[1] ?? 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i];
    if (!next) continue;
    if (next[0] <= curEnd) {
      if (next[1] > curEnd) curEnd = next[1];
    } else {
      const spanMs = Math.round(Math.max(0, curEnd - curStart));
      if (spanMs > 0) {
        total += spanMs;
        merged.push(
          Object.freeze({
            startAt: new Date(curStart).toISOString(),
            endAt: new Date(curEnd).toISOString(),
            durationMs: spanMs,
          }),
        );
      }
      curStart = next[0];
      curEnd = next[1];
    }
  }
  const finalSpanMs = Math.round(Math.max(0, curEnd - curStart));
  if (finalSpanMs > 0) {
    total += finalSpanMs;
    merged.push(
      Object.freeze({
        startAt: new Date(curStart).toISOString(),
        endAt: new Date(curEnd).toISOString(),
        durationMs: finalSpanMs,
      }),
    );
  }
  return { durationMs: total, intervals: Object.freeze(merged) };
}

/**
 * Sum contiguous failure-to-next-success red intervals across trailing 7-day
 * default-branch CI runs, returning both the aggregate `mainRedDurationMs` and
 * per-repo `mainRedByRepo` breakdown sorted descending by `durationMs`.
 * Fails closed (`mainRedDurationMs: null`, `mainRedByRepo: []`) when coverage
 * is incomplete or zero qualifying runs/outages touch the 7d window.
 */
export function computeMainRedBreakdown(
  events: readonly Record<string, unknown>[],
  observedAt: string,
): MainRedBreakdownResult {
  const parsedObservedMs = parseIsoMs(observedAt);
  const observedAtMs = parsedObservedMs ?? Date.now();
  const windowStartMs = observedAtMs - MAIN_RED_WINDOW_MS;

  const byRepoWorkflow = new Map<string, Map<string, MainCiPoint[]>>();

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (
      ev.kind === "main-branch-ci-coverage" &&
      typeof ev.complete === "boolean" &&
      !ev.complete
    ) {
      return Object.freeze({
        mainRedDurationMs: null,
        mainRedByRepo: Object.freeze([]),
      });
    }
    if (ev.kind !== "main-branch-ci") continue;
    const conclusion =
      typeof ev.conclusion === "string"
        ? ev.conclusion.trim().toLowerCase()
        : "";
    if (!QUALIFYING_CONCLUSIONS.has(conclusion)) continue;
    const ts = parseIsoMs(ev.recordedAt);
    if (ts === null) continue;

    const repoKey =
      typeof ev.repository === "string" && ev.repository.trim() !== ""
        ? ev.repository.trim()
        : "default";
    const workflow =
      typeof ev.workflow === "string" && ev.workflow.trim() !== ""
        ? ev.workflow.trim()
        : "default";
    const runId = typeof ev.runId === "number" ? ev.runId : 0;

    let workflows = byRepoWorkflow.get(repoKey);
    if (!workflows) {
      workflows = new Map<string, MainCiPoint[]>();
      byRepoWorkflow.set(repoKey, workflows);
    }
    const list = workflows.get(workflow) ?? [];
    list.push({
      ts,
      runId,
      failed: conclusion === "failure" || conclusion === "timed_out",
    });
    workflows.set(workflow, list);
  }

  let inWindowRuns = 0;
  let hasOverlappingOutage = false;
  let totalRedMs = 0;
  const perRepo: RepoMainRedBreakdown[] = [];

  for (const [repository, workflows] of byRepoWorkflow.entries()) {
    const repoIntervals: [number, number][] = [];
    let repoCurrentlyRed = false;
    for (const points of workflows.values()) {
      points.sort((a, b) => a.ts - b.ts || a.runId - b.runId);
      let redStart: number | null = null;
      for (const point of points) {
        if (point.ts < windowStartMs) {
          if (point.failed) {
            if (redStart === null) redStart = point.ts;
          } else {
            redStart = null;
          }
          continue;
        }
        inWindowRuns += 1;
        if (point.failed) {
          if (redStart === null) redStart = point.ts;
        } else if (redStart !== null) {
          const clippedStart = Math.max(windowStartMs, redStart);
          repoIntervals.push([clippedStart, Math.max(clippedStart, point.ts)]);
          hasOverlappingOutage = true;
          redStart = null;
        }
      }
      if (redStart !== null) {
        repoCurrentlyRed = true;
        const clippedStart = Math.max(windowStartMs, redStart);
        repoIntervals.push([
          clippedStart,
          Math.max(clippedStart, observedAtMs),
        ]);
        hasOverlappingOutage = true;
      }
    }
    const merged = mergeRedIntervals(repoIntervals);
    if (merged.durationMs > 0) {
      totalRedMs += merged.durationMs;
      const firstEndMs = parseIsoMs(merged.intervals[0]?.endAt);
      const lastEndMs = parseIsoMs(
        merged.intervals[merged.intervals.length - 1]?.endAt,
      );
      perRepo.push(
        Object.freeze({
          repository,
          durationMs: merged.durationMs,
          intervals: merged.intervals,
          currentlyRed: repoCurrentlyRed,
          rollsOffAt:
            !repoCurrentlyRed && lastEndMs !== null
              ? new Date(lastEndMs + MAIN_RED_WINDOW_MS).toISOString()
              : null,
          nextRollOffAt:
            firstEndMs !== null
              ? new Date(firstEndMs + MAIN_RED_WINDOW_MS).toISOString()
              : null,
        }),
      );
    }
  }

  if (inWindowRuns === 0 && !hasOverlappingOutage) {
    return Object.freeze({
      mainRedDurationMs: null,
      mainRedByRepo: Object.freeze([]),
    });
  }

  perRepo.sort(
    (a, b) =>
      b.durationMs - a.durationMs || a.repository.localeCompare(b.repository),
  );

  return Object.freeze({
    mainRedDurationMs: Math.round(totalRedMs),
    mainRedByRepo: Object.freeze(perRepo),
  });
}

/**
 * Sum contiguous failure-to-next-success red intervals across trailing 7-day
 * default-branch CI runs, preserving the last pre-window completed run state per
 * `(repository, workflow)` and clipping boundary-crossing intervals to `windowStartMs`.
 * Returns `null` when coverage is incomplete or zero qualifying runs/outages touch the 7d window.
 */
export function computeMainRedDurationMs(
  events: readonly Record<string, unknown>[],
  observedAt: string,
): number | null {
  return computeMainRedBreakdown(events, observedAt).mainRedDurationMs;
}
