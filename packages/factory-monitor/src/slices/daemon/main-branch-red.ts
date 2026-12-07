/**
 * Default-branch (`main`) CI run extraction and 7-day red-interval duration calculator.
 * Reuses already-fetched GitHub Actions workflow runs with zero extra API calls.
 */

import { parseIsoMs } from "./artifact-timing.ts";
import {
  extractWorkflowStem,
  FACTORY_WORKFLOW_MAP,
} from "./telemetry-mappers.ts";

const MAIN_RED_WINDOW_MS = 7 * 86_400_000;

const MAIN_CI_WORKFLOW_STEMS = new Set([
  "pr-require-checks",
  "factory-checks",
  "ci",
  "ci-status",
  "build",
  "test",
]);

const NON_MAIN_CI_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
  "merge_group",
  "schedule",
  "issues",
  "issue_comment",
  "workflow_dispatch",
  "release",
]);

const QUALIFYING_CONCLUSIONS = new Set(["success", "failure", "timed_out"]);

function isExcludedWorkflowStem(stem: string): boolean {
  if (!stem) return false;
  if (stem in FACTORY_WORKFLOW_MAP) return true;
  return (
    stem.startsWith("maintenance-") ||
    stem.startsWith("release-") ||
    stem.startsWith("dependabot")
  );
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

    const recordedAt =
      (typeof run.updated_at === "string" && run.updated_at.trim() !== ""
        ? run.updated_at.trim()
        : null) ??
      (typeof run.run_started_at === "string" &&
      run.run_started_at.trim() !== ""
        ? run.run_started_at.trim()
        : null) ??
      (typeof run.created_at === "string" && run.created_at.trim() !== ""
        ? run.created_at.trim()
        : observedAt);

    out.push(
      Object.freeze({
        kind: "main-branch-ci",
        repository: repoKey,
        workflow: stem || "default",
        branch: targetBranch,
        conclusion,
        ...(typeof run.id === "number" ? { runId: run.id } : {}),
        recordedAt,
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

function mergeAndSumIntervals(
  intervals: readonly (readonly [number, number])[],
): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let curStart = sorted[0]?.[0] ?? 0;
  let curEnd = sorted[0]?.[1] ?? 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i];
    if (!next) continue;
    if (next[0] <= curEnd) {
      if (next[1] > curEnd) curEnd = next[1];
    } else {
      total += Math.max(0, curEnd - curStart);
      curStart = next[0];
      curEnd = next[1];
    }
  }
  total += Math.max(0, curEnd - curStart);
  return total;
}

/**
 * Sum contiguous failure-to-next-success red intervals across trailing 7-day
 * default-branch CI runs. Returns `null` when zero qualifying runs exist, `0` when
 * at least one run completed with zero failures, or total red duration in milliseconds.
 */
export function computeMainRedDurationMs(
  events: readonly Record<string, unknown>[],
  observedAt: string,
): number | null {
  const parsedObservedMs = parseIsoMs(observedAt);
  const observedAtMs = parsedObservedMs ?? Date.now();
  const windowStartMs = observedAtMs - MAIN_RED_WINDOW_MS;

  const byRepoWorkflow = new Map<string, Map<string, MainCiPoint[]>>();
  let qualifyingRuns = 0;

  for (const ev of events) {
    if (!ev || typeof ev !== "object" || ev.kind !== "main-branch-ci") continue;
    const conclusion =
      typeof ev.conclusion === "string"
        ? ev.conclusion.trim().toLowerCase()
        : "";
    if (!QUALIFYING_CONCLUSIONS.has(conclusion)) continue;
    const ts = parseIsoMs(ev.recordedAt);
    if (ts === null || ts < windowStartMs) continue;

    qualifyingRuns += 1;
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

  if (qualifyingRuns === 0) return null;

  let totalRedMs = 0;
  for (const workflows of byRepoWorkflow.values()) {
    const repoIntervals: [number, number][] = [];
    for (const points of workflows.values()) {
      points.sort((a, b) => a.ts - b.ts || a.runId - b.runId);
      let redStart: number | null = null;
      for (const point of points) {
        if (point.failed) {
          if (redStart === null) redStart = point.ts;
        } else if (redStart !== null) {
          repoIntervals.push([redStart, Math.max(redStart, point.ts)]);
          redStart = null;
        }
      }
      if (redStart !== null) {
        repoIntervals.push([redStart, Math.max(redStart, observedAtMs)]);
      }
    }
    totalRedMs += mergeAndSumIntervals(repoIntervals);
  }

  return Math.round(totalRedMs);
}
