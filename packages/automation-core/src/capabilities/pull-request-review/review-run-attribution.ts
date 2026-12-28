import { RESOLVE_CONTEXT_CHECK_NAME } from "#shared/code-hosting/index.ts";

import type { VerifyPriorRunParams } from "./incremental-review-types.ts";

const ACTIONS_JOB_URL_PATTERN =
  /^https:\/\/[^/\s]+\/(?<repository>[^/\s]+\/[^/\s]+)\/actions\/runs\/(?<runId>\d+)\/job\/(?<jobId>\d+)$/u;
const ACTIONS_APP_SLUG = "github-actions";
const PASSING_CONCLUSION = "success";

function isResolveContextCheckName(name: string | undefined): boolean {
  return String(name ?? "").trim() === RESOLVE_CONTEXT_CHECK_NAME;
}

interface ActionsJobReference {
  readonly repository: string;
  readonly runId: number;
  readonly jobId: number;
}

export function parseActionsJobUrl(url: string | null | undefined): ActionsJobReference | null {
  const match = ACTIONS_JOB_URL_PATTERN.exec(String(url ?? ""));
  if (!match?.groups) return null;
  return Object.freeze({
    repository: String(match.groups.repository),
    runId: Number(match.groups.runId),
    jobId: Number(match.groups.jobId),
  });
}

export function hasPassingActionsCheckRun(
  params: Pick<VerifyPriorRunParams, "repository" | "run" | "checkRuns" | "attemptJobs">,
  requireResolveContextName: boolean,
): boolean {
  const { repository, run, checkRuns, attemptJobs } = params;
  const passingAttemptJobIds = new Set(
    attemptJobs
      .filter(
        (job) =>
          job?.run_id === run.id &&
          job.run_attempt === run.run_attempt &&
          job.conclusion === PASSING_CONCLUSION,
      )
      .map((job) => job.id),
  );
  const headSha = String(run.head_sha ?? "").toLowerCase();
  return checkRuns.some((check) => {
    if (check?.app?.slug !== ACTIONS_APP_SLUG || check.conclusion !== PASSING_CONCLUSION) {
      return false;
    }
    if (check.status !== undefined && check.status !== "completed") return false;
    if (requireResolveContextName && !isResolveContextCheckName(check.name)) return false;
    if (String(check.head_sha ?? "").toLowerCase() !== headSha) return false;
    const reference = parseActionsJobUrl(check.details_url);
    return (
      reference !== null &&
      reference.repository.toLowerCase() === repository.toLowerCase() &&
      reference.runId === run.id &&
      passingAttemptJobIds.has(reference.jobId)
    );
  });
}
