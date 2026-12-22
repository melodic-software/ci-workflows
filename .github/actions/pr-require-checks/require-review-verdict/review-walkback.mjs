import { isPositiveInt } from "./verdict-schema.mjs";

export const MAX_WALKBACK_RUNS = 20;

function inspectCandidateRun({ latestCheckRun, run }) {
  if (run.status !== "completed") {
    return { kind: "blocked", run, verdictCheck: null };
  }
  if (run.conclusion !== "success" && run.conclusion !== "cancelled") {
    return { kind: "blocked", run, verdictCheck: null };
  }
  if (!isPositiveInt(run.check_suite_id)) {
    return { kind: "invalid_suite", run, verdictCheck: null };
  }
  const verdictCheck = latestCheckRun(run.check_suite_id);
  if (!verdictCheck) {
    return { kind: "verdictless", run, verdictCheck: null };
  }
  if (run.conclusion === "cancelled") {
    return { kind: "blocked", run, verdictCheck };
  }
  return { kind: "verdict", run, verdictCheck };
}

function olderCandidateRuns(nonSkipped, latestId) {
  if (!isPositiveInt(latestId)) return [];
  return nonSkipped
    .filter((r) => isPositiveInt(r.id) && r.id < latestId)
    .sort((a, b) => b.id - a.id);
}

export function resolveVerdictCandidate({
  latestCheckRun,
  latest,
  nonSkipped,
}) {
  const latestInfo = inspectCandidateRun({ latestCheckRun, run: latest });
  let sawCancelled = latest.conclusion === "cancelled";
  if (latestInfo.kind !== "verdictless") {
    return { ...latestInfo, blockingPrId: latest.id ?? 0, sawCancelled };
  }
  const olderRuns = olderCandidateRuns(nonSkipped, latest.id);
  for (const older of olderRuns.slice(0, MAX_WALKBACK_RUNS)) {
    const info = inspectCandidateRun({ latestCheckRun, run: older });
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
