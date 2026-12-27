import { createRequire } from "node:module";
import process from "node:process";

import { readAll } from "./eligibility.mjs";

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
export const DAILY_HEAD_LIMIT = 30;

const stop = (reason) => ({ proceed: false, reason });
const warn = (text) => process.stdout.write(`::warning::${text}\n`);

async function findPullRequest({ request, repository, workflowRun }) {
  const [owner] = repository.split("/");
  const head = encodeURIComponent(`${owner}:${workflowRun.head_branch}`);
  const response = await request(`/repos/${repository}/pulls?state=open&head=${head}`);
  const pulls = await response.json();
  return pulls.find(
    (pr) =>
      pr.user?.id === DEPENDABOT_ID &&
      pr.head?.sha === workflowRun.head_sha &&
      pr.base?.ref === pr.base?.repo?.default_branch,
  );
}

async function readReviewNeed({ request, repository, pr, policyText }) {
  const { inputs, failure } = resolvePolicyInputs(
    { publisherAllowlist: "", packageAutoMerge: "true", reviewOnly: "[]" },
    policyText,
    repository,
  );
  if (failure) throw new Error(`Dependabot policy: ${failure}`);
  const commits = await readAll(request, `/repos/${repository}/pulls/${pr.number}/commits`);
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
    inputs,
  });
  return { comments, left };
}

const TRIGGER_ONLY_JOB = /^Review Pull Request \/ Resolve PR Context(?: \/ .*)?$/u;

function isPostTriggerReviewJob(job) {
  const name = String(job?.name ?? "");
  return (
    name.startsWith("Review Pull Request / ") &&
    !TRIGGER_ONLY_JOB.test(name) &&
    job?.conclusion !== "skipped"
  );
}

async function hasStartedReview({ request, repository, run }) {
  if (run.status !== "completed") return true;
  const response = await request(
    `/repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=${PAGE_SIZE}`,
  );
  const { jobs } = await response.json();
  return jobs.some(isPostTriggerReviewJob);
}

async function isBelowDailyLimit({ request, repository, runs }) {
  const heads = new Set(runs.map((run) => run.display_title));
  if (heads.size < DAILY_HEAD_LIMIT) return true;
  const reviewed = new Set();
  for (const run of runs) {
    if (reviewed.has(run.display_title)) continue;
    if (await hasStartedReview({ request, repository, run })) reviewed.add(run.display_title);
    if (reviewed.size >= DAILY_HEAD_LIMIT) return false;
  }
  return true;
}

async function findSpentReview({ request, repository, workflowRun, runId, now }) {
  const since = new Date(now - DAY_MS).toISOString().replace(/\.\d+Z$/u, "Z");
  const response = await request(
    `/repos/${repository}/actions/workflows/${REVIEW_WORKFLOW_FILE}/runs?event=workflow_run&actor=dependabot%5Bbot%5D&created=${encodeURIComponent(`>=${since}`)}&per_page=${PAGE_SIZE}`,
  );
  const { total_count: total, workflow_runs: runs } = await response.json();
  const earlier = runs.filter(({ id, actor }) => id < runId && actor?.id === DEPENDABOT_ID);
  const title = DEPENDABOT_REVIEW_TITLE + workflowRun.head_sha;
  for (const run of earlier.filter((candidate) => candidate.display_title === title)) {
    if (await hasStartedReview({ request, repository, run })) return "already-started";
  }
  const others = earlier.filter((run) => run.display_title !== title);
  const isListComplete = total <= runs.length;
  if (isListComplete && (await isBelowDailyLimit({ request, repository, runs: others }))) return "";
  warn(
    `No review of ${workflowRun.head_sha}: in 24 hours, ${DAILY_HEAD_LIMIT} other Dependabot commits here got a review, or this workflow ran more than ${PAGE_SIZE} times. Nothing starts it later. Review and merge this update by hand, or comment \`@dependabot recreate\` on another day.`,
  );
  return "daily-limit";
}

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

  const { comments, left } = await readReviewNeed({
    request,
    repository,
    pr,
    policyText,
  });
  if (comments === null) {
    process.stdout.write(`No review of #${pr.number}: ${left || "it merges without one"}.\n`);
    return stop("dependabot-needs-no-review");
  }
  if (readAiVerdicts(comments, pr.head.sha).length > 0) {
    return stop("already-reviewed");
  }
  const spent = await findSpentReview({
    request,
    repository,
    workflowRun,
    runId,
    now,
  });
  return spent ? stop(spent) : { ...decision, reason: "dependabot-review" };
}
