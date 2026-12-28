// @ts-check
import { nextLink } from "./github-client.mjs";
import {
  HEAD_REF,
  isPlainObject,
  RUN_ID,
  readOrRefuse,
  readRerunner,
  requireOnDefaultBranch,
  SHA,
  Stop,
  splitTokens,
  stopped,
} from "./pull-checks.mjs";

/** @import { ActorCheck, Trigger, ScheduleFilter, WorkflowFilter } from "./types.ts" */
/** @import { Attempt, Conclusions, Job, ParseTokens, TriggerEvent, UpstreamJob } from "./types.ts" */

const ACTIONS_BOT_ID = 41898282; // magic-id: allow GitHub platform github-actions[bot] user ID (https://github.com/melodic-software/standards/blob/main/components/no-magic-ids/check-no-magic-ids.mjs)
export const MERGE_QUEUE_BOT_ID = 118344674; // magic-id: allow GitHub platform github-merge-queue[bot] user ID (https://github.com/melodic-software/standards/blob/main/components/no-magic-ids/check-no-magic-ids.mjs)
const MAX_JOB_PAGES = 50;
const KNOWN_WORKFLOW_RUN_CONCLUSIONS = new Set([
  "success",
  "failure",
  "timed_out",
  "startup_failure",
  "cancelled",
  "neutral",
  "skipped",
  "action_required",
]);
const EVENT_NAME_TOKEN = /^[a-z][a-z0-9_]{0,39}$/;
const WORKFLOW_FILE_PATH = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;

/** @param {string} token */
const isWorkflowPath = (token) => WORKFLOW_FILE_PATH.test(token) && !token.includes("..");

/** @type {ParseTokens} */
function parseTokens(raw, isValid, { allowEmpty = false } = {}) {
  const tokens = splitTokens(String(raw ?? ""));
  if ((tokens.length === 0 && !allowEmpty) || !tokens.every(isValid)) {
    throw new Stop("untrusted-actor");
  }
  return new Set(tokens);
}

/** @param {ActorCheck} params */
async function verifyRunActor({
  github,
  repository,
  runId,
  runAttempt,
  list,
  deniedIds,
  requireKind,
  lanesAppId,
}) {
  const rerunnerId = await readRerunner(github, repository, runId, runAttempt);
  const pool = requireKind === "human" ? list.humans : list.ids;
  const firstAttemptTrusted =
    String(runAttempt) === "1" &&
    (list.ids.has(rerunnerId) ||
      rerunnerId === ACTIONS_BOT_ID ||
      rerunnerId === MERGE_QUEUE_BOT_ID);
  const rerunTrusted =
    pool.has(rerunnerId) || (rerunnerId === lanesAppId && list.ids.has(rerunnerId));
  if (deniedIds.has(rerunnerId) || !(firstAttemptTrusted || rerunTrusted)) {
    throw new Stop("untrusted-rerunner");
  }
}

/** @param {Attempt} params */
async function listAttemptJobs({ github, repository, runId, attempt }) {
  const basePath = `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs`;
  /** @type {Job[]} */
  const jobs = [];
  let apiPath = `${basePath}?per_page=100`;
  let totalCount = null;
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const body = await readOrRefuse(github, apiPath);
    const pageJobs = Array.isArray(body?.jobs) ? body.jobs : [];
    jobs.push(...pageJobs);
    if (typeof body?.total_count === "number") {
      totalCount = body.total_count;
    }
    const next = nextLink(body);
    if (next?.startsWith(basePath)) {
      apiPath = next;
      continue;
    }
    if (next) throw new Stop("upstream-job-skipped");
    if (totalCount === null || jobs.length >= totalCount) return jobs;
    if (pageJobs.length === 0) throw new Stop("upstream-job-skipped");
    apiPath = `${basePath}?per_page=100&page=${page + 1}`;
  }
  throw new Stop("upstream-job-skipped");
}

/** @param {UpstreamJob} options */
async function requireMatchingUpstreamJob({
  github,
  repository,
  runId,
  attempt,
  jobName,
  allowedConclusions,
}) {
  const jobs = await listAttemptJobs({ github, repository, runId, attempt });
  const matched = jobs.filter(
    (job) =>
      typeof job?.name === "string" &&
      (job.name === jobName || job.name.startsWith(`${jobName} / `)),
  );
  const passed =
    matched.length > 0 &&
    matched.some((job) => job.status === "completed" && allowedConclusions.has(job.conclusion)) &&
    matched.every(
      (job) =>
        job.status === "completed" &&
        (allowedConclusions.has(job.conclusion) || job.conclusion === "skipped"),
    );
  if (!passed) {
    throw new Stop("upstream-job-skipped");
  }
}

/** @param {Trigger & ActorCheck & WorkflowFilter} options */
export async function checkTrustedWorkflowRun({
  github,
  repository,
  event,
  list,
  deniedIds,
  requireKind,
  lanesAppId,
  trustedWorkflowRunPath,
  trustedWorkflowRunJob = "",
  trustedWorkflowRunConclusions = "success",
  trustedWorkflowRunEvents = "",
  runId,
  runAttempt,
}) {
  const allowedPaths = parseTokens(trustedWorkflowRunPath, isWorkflowPath);
  /** @type {Conclusions} */
  const allowedConclusions = parseTokens(trustedWorkflowRunConclusions ?? "success", (token) =>
    KNOWN_WORKFLOW_RUN_CONCLUSIONS.has(token),
  );
  const allowedEvents = parseTokens(
    trustedWorkflowRunEvents,
    (token) => EVENT_NAME_TOKEN.test(token),
    { allowEmpty: true },
  );
  const defaultBranch = event.repository?.default_branch;
  const run = event.workflow_run;
  if (
    !isPlainObject(run) ||
    !RUN_ID.test(String(run.id ?? "")) ||
    !Number.isInteger(run.run_attempt) ||
    run.run_attempt < 1 ||
    typeof defaultBranch !== "string" ||
    !HEAD_REF.test(defaultBranch) ||
    run.repository?.full_name !== repository ||
    run.head_repository?.full_name !== repository ||
    !allowedPaths.has(run.path) ||
    run.head_branch !== defaultBranch ||
    !allowedConclusions.has(run.conclusion) ||
    (allowedEvents.size > 0 && !allowedEvents.has(run.event)) ||
    !SHA.test(run.head_sha ?? "")
  ) {
    throw new Stop("untrusted-actor");
  }
  const upstream = await readOrRefuse(github, `/repos/${repository}/actions/runs/${run.id}`);
  if (
    String(upstream.id) !== String(run.id) ||
    upstream.repository?.full_name !== repository ||
    upstream.head_repository?.full_name !== repository ||
    upstream.path !== run.path ||
    upstream.head_branch !== defaultBranch ||
    upstream.head_sha !== run.head_sha ||
    upstream.run_attempt !== run.run_attempt ||
    upstream.conclusion !== run.conclusion ||
    (allowedEvents.size > 0 && upstream.event !== run.event)
  ) {
    throw new Stop("untrusted-actor");
  }
  if (trustedWorkflowRunJob !== "") {
    await requireMatchingUpstreamJob({
      github,
      repository,
      runId: String(run.id),
      attempt: run.run_attempt,
      jobName: trustedWorkflowRunJob,
      allowedConclusions,
    });
  }
  await requireOnDefaultBranch(
    github,
    repository,
    defaultBranch,
    upstream.head_sha,
    "untrusted-actor",
  );
  await verifyRunActor({
    github,
    repository,
    runId,
    runAttempt,
    list,
    deniedIds,
    requireKind,
    lanesAppId,
  });
  return { ...stopped("ok"), proceed: "true" };
}

/** @param {TriggerEvent} event @param {string} repository @param {string | undefined} ref */
export function isDefaultBranchRef(event, repository, ref) {
  const defaultBranch = event.repository?.default_branch;
  return (
    typeof defaultBranch === "string" &&
    HEAD_REF.test(defaultBranch) &&
    event.repository?.full_name === repository &&
    ref === `refs/heads/${defaultBranch}`
  );
}

/** @param {Trigger & ActorCheck & ScheduleFilter} options */
export async function checkScheduleTrigger({
  github,
  repository,
  event,
  list,
  deniedIds,
  requireKind,
  lanesAppId,
  ref = "",
  sha = "",
  runId,
  runAttempt,
}) {
  if (!isDefaultBranchRef(event, repository, ref)) {
    throw new Stop("untrusted-actor");
  }
  const defaultBranch = event.repository?.default_branch;
  if (sha !== "") {
    if (!SHA.test(sha)) {
      throw new Stop("untrusted-actor");
    }
    await requireOnDefaultBranch(github, repository, defaultBranch, sha, "untrusted-actor");
  }
  await verifyRunActor({
    github,
    repository,
    runId,
    runAttempt,
    list,
    deniedIds,
    requireKind,
    lanesAppId,
  });
  return { ...stopped("ok"), proceed: "true" };
}
