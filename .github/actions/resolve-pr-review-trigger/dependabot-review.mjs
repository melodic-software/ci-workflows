// @ts-check
import { createRequire } from "node:module";
import process from "node:process";

import { isPostContextReviewJob } from "#automation-core/code-hosting";

import { matchesReferencedWorkflow, SHARED_REVIEW } from "../_review-verdict/pass-file.mjs";
import { readDependabotReviewsPerDay } from "./daily-limit.mjs";
import { readAll } from "./eligibility.mjs";

/** @import { Decision, Stop, Reader, RunReader, DependabotPull, DependabotRequest } from "./types.ts" */
/** @import { WorkflowRun, Jobs, Runs, Job } from "../check-trusted-trigger/types.ts" */
/** @import { PullCommit, PullComment } from "../automerge-dependabot/types.ts" */

const require = createRequire(import.meta.url);
const {
  DEPENDABOT_ID,
  DEPENDABOT_REVIEW_TITLE,
  REVIEW_WORKFLOW_FILE,
  gateFailure,
  parseCommitMetadata,
  readAiVerdicts,
  resolvePolicyInputs,
} = require("../automerge-dependabot/gate.cjs");

const PAGE_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

/** @param {string} reason @returns {Stop} */
const stop = (reason) => ({ proceed: false, reason });
/** @param {string} text */
const warn = (text) => process.stdout.write(`::warning::${text}\n`);

/** @param {RunReader} params */
async function findPullRequest({ request, repository, workflowRun }) {
  const [owner] = repository.split("/");
  const head = encodeURIComponent(`${owner}:${workflowRun.head_branch}`);
  const response = await request(`/repos/${repository}/pulls?state=open&head=${head}`);
  /** @type {DependabotPull[]} */
  const pulls = await response.json();
  return pulls.find(
    (pr) =>
      pr.user?.id === DEPENDABOT_ID &&
      pr.head?.sha === workflowRun.head_sha &&
      pr.base?.ref === pr.base?.repo?.default_branch,
  );
}

/** @param {Reader & { pr: DependabotPull, policyText: string }} params */
export async function readReviewNeed({ request, repository, pr, policyText }) {
  const policy = resolvePolicyInputs(
    { publisherAllowlist: "", packageAutoMerge: "true", reviewOnly: "[]" },
    policyText,
    repository,
  );
  if ("failure" in policy) throw new Error(`Dependabot policy: ${policy.failure}`);
  /** @type {PullCommit[]} */
  const commits = await readAll(request, `/repos/${repository}/pulls/${pr.number}/commits`);
  /** @type {PullComment[] | null} */
  let comments = null;
  const left = await gateFailure({
    pr,
    updates: parseCommitMetadata(commits.at(-1)?.commit?.message, pr.head.ref),
    listCommits: async () => commits,
    listComments: async () => {
      comments = await readAll(request, `/repos/${repository}/issues/${pr.number}/comments`);
      return comments;
    },
    listFiles: () => readAll(request, `/repos/${repository}/pulls/${pr.number}/files`),
    proveReview: async () => "its review has not started",
    inputs: policy.inputs,
  });
  return { comments, left };
}

/** @param {Job} job */
function isPostTriggerReviewJob(job) {
  return isPostContextReviewJob(String(job?.name ?? "")) && job?.conclusion !== "skipped";
}

/** @param {Reader & { run: WorkflowRun }} params */
async function hasStartedReview({ request, repository, run }) {
  if (run.status !== "completed") return true;
  if (!matchesReferencedWorkflow(run, SHARED_REVIEW)) return false;
  const response = await request(
    `/repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=${PAGE_SIZE}`,
  );
  /** @type {Jobs} */
  const { jobs } = await response.json();
  return jobs.some(isPostTriggerReviewJob);
}

/** @param {Reader & { runs: WorkflowRun[], limit: number }} params */
async function isBelowDailyLimit({ request, repository, runs, limit }) {
  const heads = new Set(runs.map((run) => run.display_title));
  if (heads.size < limit) return true;
  /** @type {Set<string>} */
  const reviewed = new Set();
  for (const run of runs) {
    if (reviewed.has(run.display_title)) continue;
    if (await hasStartedReview({ request, repository, run })) reviewed.add(run.display_title);
    if (reviewed.size >= limit) return false;
  }
  return true;
}

/** @param {RunReader & { runId: number, now: number, isRefused: boolean, isPrivate: boolean }} params */
async function findSpentReview({
  request,
  repository,
  workflowRun,
  runId,
  now,
  isRefused,
  isPrivate,
}) {
  const since = new Date(now - DAY_MS).toISOString().replace(/\.\d+Z$/u, "Z");
  const response = await request(
    `/repos/${repository}/actions/workflows/${REVIEW_WORKFLOW_FILE}/runs?event=workflow_run&actor=dependabot%5Bbot%5D&created=${encodeURIComponent(`>=${since}`)}&per_page=${PAGE_SIZE}`,
  );
  /** @type {Runs} */
  const { total_count: total, workflow_runs: runs } = await response.json();
  const earlier = runs.filter(({ id, actor }) => id < runId && actor?.id === DEPENDABOT_ID);
  const title = DEPENDABOT_REVIEW_TITLE + workflowRun.head_sha;
  const ofSameCommit = earlier.filter((run) => run.display_title === title);
  for (const run of ofSameCommit) {
    const isOver = run.status === "completed" || run.status === "waiting";
    if (isRefused && isOver) continue;
    if (await hasStartedReview({ request, repository, run })) return "already-started";
  }
  const others = earlier.filter((run) => run.display_title !== title);
  const isListComplete = total <= runs.length;
  const limit = await readDependabotReviewsPerDay({ request, repository, isPrivate });
  if (isListComplete && (await isBelowDailyLimit({ request, repository, runs: others, limit }))) {
    return "";
  }
  warn(
    `No review of ${workflowRun.head_sha}: in 24 hours, ${limit} other Dependabot commits here got a review, or this workflow ran more than ${PAGE_SIZE} times. Nothing starts it later. Review and merge this update by hand, or comment \`@dependabot recreate\` on another day.`,
  );
  return "daily-limit";
}

/** @param {DependabotRequest} params @returns {Promise<Decision>} */
export async function resolveDependabotReview({
  request,
  repository,
  payload,
  policyText,
  runId,
  validate,
  isDependabotReviewEnabled,
  now = Date.now(),
}) {
  if (!isDependabotReviewEnabled) return stop("dependabot-review-off");
  const workflowRun = payload.workflow_run;
  if (workflowRun?.event !== "pull_request" || workflowRun.actor?.id !== DEPENDABOT_ID) {
    return stop("not-a-dependabot-push");
  }
  const pr = await findPullRequest({ request, repository, workflowRun });
  if (!pr) return stop("no-current-dependabot-pull-request");
  const decision = validate(pr);
  if (!decision.proceed) return decision;

  const { comments, left } = await readReviewNeed({ request, repository, pr, policyText });
  if (comments === null) {
    process.stdout.write(`No review of #${pr.number}: ${left || "it merges without one"}.\n`);
    return stop("dependabot-needs-no-review");
  }
  const verdicts = readAiVerdicts(comments, pr.head.sha);
  const isRefused = verdicts.length > 0 && verdicts.every(({ outcome }) => outcome === "waiting");
  if (verdicts.length > 0 && !isRefused) return stop("already-reviewed");
  const spent = await findSpentReview({
    request,
    repository,
    workflowRun,
    runId,
    now,
    isRefused,
    isPrivate: payload.repository?.private ?? false,
  });
  return spent ? stop(spent) : { ...decision, reason: "dependabot-review" };
}
