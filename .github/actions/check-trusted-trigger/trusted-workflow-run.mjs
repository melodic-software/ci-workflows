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
  stopped,
} from "./pull-checks.mjs";

const ACTIONS_BOT_ID = 41898282; // magic-id: allow GitHub platform github-actions[bot] user ID (https://github.com/melodic-software/standards/blob/main/components/no-magic-ids/check-no-magic-ids.mjs)
const MERGE_QUEUE_BOT_ID = 118344674; // magic-id: allow GitHub platform github-merge-queue[bot] user ID (https://github.com/melodic-software/standards/blob/main/components/no-magic-ids/check-no-magic-ids.mjs)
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

function parseTrustedWorkflowPaths(raw) {
  const tokens = String(raw ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Stop("untrusted-actor");
  }
  for (const token of tokens) {
    if (!WORKFLOW_FILE_PATH.test(token) || token.includes("..")) {
      throw new Stop("untrusted-actor");
    }
  }
  return new Set(tokens);
}

function parseTrustedConclusions(raw) {
  const tokens = String(raw ?? "success")
    .split(/[\s,]+/)
    .filter(Boolean);
  if (
    tokens.length === 0 ||
    tokens.some((token) => !KNOWN_WORKFLOW_RUN_CONCLUSIONS.has(token))
  ) {
    throw new Stop("untrusted-actor");
  }
  return new Set(tokens);
}

function parseTrustedEvents(raw) {
  const tokens = String(raw ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);
  if (tokens.some((token) => !EVENT_NAME_TOKEN.test(token))) {
    throw new Stop("untrusted-actor");
  }
  return new Set(tokens);
}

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
      rerunnerId === MERGE_QUEUE_BOT_ID) &&
    !deniedIds.has(rerunnerId);
  const rerunTrusted =
    (pool.has(rerunnerId) ||
      (lanesAppId !== null &&
        rerunnerId === lanesAppId &&
        list.ids.has(rerunnerId))) &&
    !deniedIds.has(rerunnerId);
  if (!firstAttemptTrusted && !rerunTrusted) {
    throw new Stop("untrusted-rerunner");
  }
}

async function listAttemptJobs({ github, repository, runId, attempt }) {
  const basePath = `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs`;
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
    if (next || (totalCount !== null && jobs.length < totalCount)) {
      if (next || pageJobs.length === 0 || page === MAX_JOB_PAGES) {
        throw new Stop("upstream-job-skipped");
      }
      apiPath = `${basePath}?per_page=100&page=${page + 1}`;
      continue;
    }
    return jobs;
  }
  throw new Stop("upstream-job-skipped");
}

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
    matched.some(
      (job) =>
        job.status === "completed" && allowedConclusions.has(job.conclusion),
    ) &&
    matched.every(
      (job) =>
        job.status === "completed" &&
        (allowedConclusions.has(job.conclusion) ||
          job.conclusion === "skipped"),
    );
  if (!passed) {
    throw new Stop("upstream-job-skipped");
  }
}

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
  const allowedPaths = parseTrustedWorkflowPaths(trustedWorkflowRunPath);
  const allowedConclusions = parseTrustedConclusions(
    trustedWorkflowRunConclusions,
  );
  const allowedEvents = parseTrustedEvents(trustedWorkflowRunEvents);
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
  const upstream = await readOrRefuse(
    github,
    `/repos/${repository}/actions/runs/${run.id}`,
  );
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
  const defaultBranch = event.repository?.default_branch;
  if (
    typeof defaultBranch !== "string" ||
    !HEAD_REF.test(defaultBranch) ||
    event.repository?.full_name !== repository ||
    ref !== `refs/heads/${defaultBranch}`
  ) {
    throw new Stop("untrusted-actor");
  }
  if (sha !== "") {
    if (!SHA.test(sha)) {
      throw new Stop("untrusted-actor");
    }
    await requireOnDefaultBranch(
      github,
      repository,
      defaultBranch,
      sha,
      "untrusted-actor",
    );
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
