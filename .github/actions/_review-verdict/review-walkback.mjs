// @ts-check
import { isPositiveInt } from "./merge-queue.mjs";

/** @import { ReviewCheck, Published, RunReaders, RunOrder, Candidate, Resolution, Options } from "./types.ts" */
/** @import { WorkflowRun } from "../check-trusted-trigger/types.ts" */

const MAX_WALKBACK_RUNS = 20;

/** @param {{ run: WorkflowRun, verdictCheck: ReviewCheck | null, hasPublishedOutcome: Published | undefined }} params */
function isVerdictlessCancelled({ run, verdictCheck, hasPublishedOutcome }) {
  if ((run.run_attempt ?? 1) !== 1 || typeof hasPublishedOutcome !== "function") {
    return false;
  }
  const checkAllowsWalkback =
    !verdictCheck ||
    (verdictCheck.status === "completed" &&
      (verdictCheck.conclusion === "skipped" || verdictCheck.conclusion === "cancelled"));
  return checkAllowsWalkback && !hasPublishedOutcome(run, verdictCheck);
}

/** @param {RunReaders & { run: WorkflowRun }} params @returns {Candidate} */
function inspectCandidateRun({ latestCheckRun, hasPublishedOutcome, run }) {
  if (run.status !== "completed") {
    return { kind: "blocked", run, verdictCheck: null };
  }
  if (run.conclusion !== "success" && run.conclusion !== "cancelled") {
    return { kind: "blocked", run, verdictCheck: null };
  }
  if (!isPositiveInt(run.check_suite_id)) {
    return { kind: "invalid_suite", run, verdictCheck: null };
  }
  const verdictCheck = latestCheckRun(run);
  if (run.conclusion === "cancelled") {
    return isVerdictlessCancelled({ run, verdictCheck, hasPublishedOutcome })
      ? { kind: "verdictless", run, verdictCheck: null }
      : { kind: "blocked", run, verdictCheck };
  }
  if (!verdictCheck) {
    return { kind: "verdictless", run, verdictCheck: null };
  }
  return { kind: "verdict", run, verdictCheck };
}

/** @param {WorkflowRun[]} nonSkipped @param {WorkflowRun} latest @param {RunOrder} isAfter */
function olderCandidateRuns(nonSkipped, latest, isAfter) {
  if (!isPositiveInt(latest.id)) return [];
  return nonSkipped
    .filter((r) => isPositiveInt(r.id) && isAfter(latest, r))
    .sort((a, b) => (isAfter(a, b) ? -1 : 1));
}

/**
 * @param {RunReaders & { latest: WorkflowRun, nonSkipped: WorkflowRun[], isAfter: RunOrder }} params
 * @returns {Resolution}
 */
export function resolveVerdictCandidate({
  latestCheckRun,
  hasPublishedOutcome,
  latest,
  nonSkipped,
  isAfter,
}) {
  const latestInfo = inspectCandidateRun({ latestCheckRun, hasPublishedOutcome, run: latest });
  let sawCancelled = latest.conclusion === "cancelled";
  if (latestInfo.kind !== "verdictless") {
    return { ...latestInfo, blockingPrId: latest.id ?? 0, sawCancelled };
  }
  const olderRuns = olderCandidateRuns(nonSkipped, latest, isAfter);
  for (const older of olderRuns.slice(0, MAX_WALKBACK_RUNS)) {
    const info = inspectCandidateRun({ latestCheckRun, hasPublishedOutcome, run: older });
    if (older.conclusion === "cancelled") sawCancelled = true;
    if (info.kind === "verdictless") continue;
    return { ...info, blockingPrId: older.id, sawCancelled };
  }
  if (olderRuns.length > MAX_WALKBACK_RUNS) {
    return {
      kind: "walkback_limit",
      run: latest,
      verdictCheck: null,
      blockingPrId: latest.id ?? 0,
      sawCancelled,
    };
  }
  return {
    kind: "verdictless",
    run: latest,
    verdictCheck: null,
    blockingPrId: 0,
    sawCancelled,
  };
}

/** @param {Pick<Options, "verdictCheckName"> & { headSha: string, resolved: Resolution }} params */
export function formatReviewFailure({ headSha, verdictCheckName, resolved }) {
  const runUrl = String(resolved.run.html_url ?? resolved.run.id);
  if (resolved.kind === "invalid_suite") {
    return `${headSha}: review run (${runUrl}) has no valid check_suite_id`;
  }
  if (resolved.kind === "walkback_limit") {
    return `${headSha}: review workflow (${runUrl}) exceeded verdict walkback limit (${MAX_WALKBACK_RUNS}) without '${verdictCheckName}'`;
  }
  if (resolved.kind === "verdict") {
    return `${headSha}: review workflow (${runUrl}) '${verdictCheckName}' did not pass (status=${resolved.verdictCheck.status}, conclusion=${resolved.verdictCheck.conclusion})`;
  }
  if (resolved.kind === "verdictless" && !resolved.sawCancelled) {
    return `${headSha}: review workflow (${runUrl}) did not execute '${verdictCheckName}' (status=${resolved.run.status}, conclusion=${resolved.run.conclusion})`;
  }
  return `${headSha}: review workflow (${runUrl}) did not pass (status=${resolved.run.status}, conclusion=${resolved.run.conclusion})`;
}
