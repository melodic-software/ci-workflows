import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

import workflowCommands from "../../scripts/workflow-commands.cjs";
import { budgetedClient, pages } from "../_shared/github-rest.mjs";
import { loadTrustedList, trustedListPath } from "../check-trusted-trigger/trusted-actors.mjs";

const QUEUE_REF = /^refs\/heads\/gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]{40}$/u;
const TESTED_COMMIT = /^([0-9a-f]{40}): /u;
const COMMIT = /^[0-9a-f]{40}$/u;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;
const PAGE = 100;
const GATE_JOB = "CI Status";
const RUN_CHECKS_CORE_SUFFIX = " / Core Checks";
const RUN_CHECKS_REPO_CODE_SUFFIX = " / Run Repository Code Checks";
const RUN_CHECKS_REPO_CODE_NESTED_SUFFIX =
  " / Run Repository Code Checks / Run Repository Code Checks";
const RUN_CHECKS_SINGLE_CALLER_SUFFIX = " / Run Checks Single";
const RUN_CHECKS_SINGLE_JOB_SUFFIX = " / Run Checks Single / Checks";
const RUN_CHECKS_MERGE_QUEUE_ONLY_SUFFIX = " / Check Late Hold";

export class RunEverything extends Error {}

function must(condition, reason) {
  if (!condition) throw new RunEverything(reason);
}

const listed = (value) =>
  (value ?? "")
    .split(/[\n,]/u)
    .map((item) => item.trim())
    .filter(Boolean);

export function readOptions(env) {
  const maxAgeMinutes = Number(env.MAX_AGE_MINUTES);
  must(
    Number.isInteger(maxAgeMinutes) && maxAgeMinutes > 0,
    "max-age-minutes is not a whole number above 0",
  );
  const liveRepositories = listed(env.LIVE_REPOSITORIES);
  must(
    liveRepositories.every((name) => REPOSITORY.test(name)),
    "live-repositories holds something other than owner/name",
  );
  return {
    maxAgeMinutes,
    liveRepositories,
    skippableJobs: new Set(listed(env.SKIPPABLE_JOBS)),
  };
}

async function readQueue({ read, env, event }) {
  must(
    env.GITHUB_EVENT_NAME === "merge_group",
    "only a merge queue run repeats the checks of a pull request",
  );
  must(env.GITHUB_RUN_ATTEMPT === "1", "this run was started again by hand");
  const group = event.merge_group;
  const number = QUEUE_REF.exec(group?.head_ref ?? "")?.[1];
  must(number, "the queue branch names no pull request");
  const repo = `/repos/${env.GITHUB_REPOSITORY}`;
  const [run, pull] = await Promise.all([
    read(`${repo}/actions/runs/${env.GITHUB_RUN_ID}`),
    read(`${repo}/pulls/${number}`),
  ]);
  must(
    run?.event === "merge_group" && run.head_sha === group.head_sha,
    "this run could not be read",
  );
  must(COMMIT.test(pull?.head?.sha), "the pull request could not be read");
  must(pull.head.repo?.id === run.repository.id, "the pull request comes from a fork");
  return { repo, group, run, pull };
}

// A pull_request run takes its workflow from the merge with the base, so another base could bring a workflow that prints any title:
// https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request
async function requireOneBase({ read, repo, pull, earlier }) {
  const [owner] = pull.head.repo.full_name.split("/");
  const [sameBranch, events] = await Promise.all([
    pages(
      (_method, path) => read(path),
      `${repo}/pulls?state=all&head=${owner}:${encodeURIComponent(pull.head.ref)}`,
    ),
    read(`${repo}/issues/${pull.number}/events?per_page=${PAGE}`),
  ]);
  must(
    sameBranch.filter((other) => other.head?.sha === pull.head.sha).length === 1,
    "the commit is not the head of exactly one pull request",
  );
  // Write access is enough to delete a newer run, so the newest one left can belong to a pull request that has moved on to another commit:
  // https://docs.github.com/en/rest/actions/workflow-runs#delete-a-workflow-run
  must(
    sameBranch.every(
      (other) =>
        other.number === pull.number ||
        Date.parse(other.closed_at) < Date.parse(earlier.created_at),
    ),
    "another pull request used this branch during or after the earlier run",
  );
  must(
    Array.isArray(events) &&
      events.length < PAGE &&
      !events.some((entry) => String(entry.event).includes("base_")),
    "the pull request changed its base branch, or its history could not be read",
  );
}

async function readEarlierRun({ read, repo, run, pull }) {
  const answer = await read(
    `${repo}/actions/workflows/${run.workflow_id}/runs?event=pull_request&head_sha=${pull.head.sha}&per_page=${PAGE}`,
  );
  const runs = answer?.workflow_runs ?? [];
  must(
    runs.length > 0 && runs.length === answer.total_count,
    "the pull request has no run of this workflow on its last commit",
  );
  const earlier = runs.reduce((a, b) => (b.run_number > a.run_number ? b : a));
  return { earlier, olderRuns: runs.filter((other) => other !== earlier) };
}

function requireSource({ run, earlier, pull, trusted }) {
  must(
    earlier.workflow_id === run.workflow_id &&
      earlier.event === "pull_request" &&
      earlier.head_sha === pull.head.sha &&
      earlier.head_branch === pull.head.ref,
    "the earlier run belongs to another workflow, event or commit",
  );
  must(earlier.head_repository?.id === run.repository.id, "the earlier run comes from a fork");
  must(
    trusted.has(earlier.actor?.id) && trusted.has(earlier.triggering_actor?.id),
    "the earlier run was started by an actor that is not on the trusted list",
  );
}

function requirePass({ earlier, now, maxAgeMinutes }) {
  must(
    earlier.status === "completed" && earlier.conclusion === "success",
    "the newest run of the pull request did not pass",
  );
  must(earlier.run_attempt === 1, "the earlier run passed only after a re-run");
  const age = now - Date.parse(earlier.created_at);
  must(
    age >= 0 && age <= maxAgeMinutes * 60_000,
    `the earlier run is older than ${maxAgeMinutes} minutes`,
  );
}

const selfWorkflowPath = (path, sha, ownPrefix, ownSha) => {
  if (!ownPrefix || !path.startsWith(ownPrefix) || sha !== ownSha) return null;
  const at = path.lastIndexOf("@");
  const full = at === -1 ? path : path.slice(0, at);
  return full.slice(ownPrefix.length);
};

const sharedVersions = (run, ownPrefix, ownSha) =>
  (run.referenced_workflows ?? []).map(({ path, sha }) => {
    must(COMMIT.test(sha), "the version of a shared workflow is not recorded");
    const selfPath = selfWorkflowPath(path, sha, ownPrefix, ownSha);
    if (selfPath) return `${ownPrefix}${selfPath}@self`;
    return `${path} ${sha}`;
  });

async function requireSameVersions({
  read,
  repo,
  run,
  earlier,
  liveRepositories,
  ownPrefix,
  tested,
  group,
}) {
  const before = sharedVersions(earlier, ownPrefix, tested).sort();
  const after = sharedVersions(run, ownPrefix, group.head_sha).sort();
  must(
    before.length > 0 && before.join("\n") === after.join("\n"),
    "the shared workflows changed after the earlier run",
  );
  const topWorkflow = run.path.split("@")[0];
  const selfWorkflows = [
    ...new Set(
      (run.referenced_workflows ?? [])
        .map(({ path, sha }) => selfWorkflowPath(path, sha, ownPrefix, group.head_sha))
        .filter((workflowPath) => workflowPath && workflowPath !== topWorkflow),
    ),
  ];
  await Promise.all([
    ...selfWorkflows.map(async (workflowPath) => {
      const [baseFile, headFile] = await Promise.all([
        read(`${repo}/contents/${workflowPath}?ref=${group.base_sha}`),
        read(`${repo}/contents/${workflowPath}?ref=${group.head_sha}`),
      ]);
      must(
        COMMIT.test(baseFile?.sha) && baseFile.sha === headFile?.sha,
        `the pull request changes ${workflowPath}`,
      );
    }),
    ...liveRepositories.map(async (name) => {
      const [last] =
        (await read(`/repos/${name}/activity?ref=refs%2Fheads%2Fmain&per_page=1`)) ?? [];
      must(
        Date.parse(last?.timestamp) < Date.parse(earlier.created_at),
        `${name} changed after the earlier run, or its history could not be read`,
      );
    }),
  ]);
}

async function requireSameFiles({ read, repo, group, run, earlier, pull }) {
  const tested = TESTED_COMMIT.exec(earlier.display_title ?? "")?.[1];
  must(tested, "the earlier run does not name the commit it tested");
  const [path] = run.path.split("@");
  const file = (ref) => read(`${repo}/contents/${path}?ref=${ref}`);
  const [before, after, baseFile, headFile] = await Promise.all([
    read(`${repo}/git/commits/${tested}`),
    read(`${repo}/git/commits/${group.head_sha}`),
    file(group.base_sha),
    file(group.head_sha),
  ]);
  const parents = before?.parents?.map(({ sha }) => sha).join(" ");
  must(
    parents === `${group.base_sha} ${pull.head.sha}`,
    "the base branch moved after the earlier run",
  );
  must(
    COMMIT.test(before.tree?.sha) && before.tree.sha === after?.tree?.sha,
    "the files differ from those of the earlier run",
  );
  must(
    COMMIT.test(baseFile?.sha) && baseFile.sha === headFile?.sha,
    `the pull request changes ${path}`,
  );
  return tested;
}

async function readJobs({ read, repo, id }) {
  const answer = await read(`${repo}/actions/runs/${id}/jobs?per_page=${PAGE}`);
  const jobs = answer?.jobs ?? [];
  must(jobs.length === answer?.total_count, `the jobs of run ${id} could not be read`);
  return jobs;
}

async function requireNoFailure({ read, repo, run, olderRuns }) {
  const answer = await read(
    `${repo}/actions/workflows/${run.workflow_id}/runs?event=merge_group&branch=${encodeURIComponent(run.head_branch)}&per_page=${PAGE}`,
  );
  const groupRuns = answer?.workflow_runs ?? [];
  must(
    groupRuns.length === answer?.total_count && groupRuns.some(({ id }) => id === run.id),
    "the queue runs of this group could not be read",
  );
  const others = [...olderRuns, ...groupRuns.filter(({ id }) => id !== run.id)];
  await Promise.all(
    others.map(async (other) => {
      must(
        other.status === "completed" && other.run_attempt === 1,
        `run ${other.id} of the same files was started again or is not finished`,
      );
      if (other.conclusion === "success") return;
      const jobs = await readJobs({ read, repo, id: other.id });
      const failed = jobs.filter(
        ({ name, conclusion }) =>
          !["success", "skipped", "cancelled"].includes(conclusion) &&
          !(other.event === "pull_request" && name === GATE_JOB),
      );
      must(
        failed.length === 0,
        `run ${other.id} of the same files failed: ${failed.map(({ name }) => name).join(", ")}`,
      );
    }),
  );
}

function isRunChecksAlternateModeSkip(name, succeededJobs) {
  for (const suffix of [RUN_CHECKS_CORE_SUFFIX, RUN_CHECKS_REPO_CODE_SUFFIX]) {
    if (name.endsWith(suffix)) {
      const prefix = name.slice(0, -suffix.length);
      return prefix !== "" && succeededJobs.has(`${prefix}${RUN_CHECKS_SINGLE_JOB_SUFFIX}`);
    }
  }
  if (name.endsWith(RUN_CHECKS_SINGLE_CALLER_SUFFIX)) {
    const prefix = name.slice(0, -RUN_CHECKS_SINGLE_CALLER_SUFFIX.length);
    return (
      prefix !== "" &&
      succeededJobs.has(`${prefix}${RUN_CHECKS_CORE_SUFFIX}`) &&
      (succeededJobs.has(`${prefix}${RUN_CHECKS_REPO_CODE_NESTED_SUFFIX}`) ||
        succeededJobs.has(`${prefix}${RUN_CHECKS_REPO_CODE_SUFFIX}`))
    );
  }
  return false;
}

async function requireEveryJob({ read, repo, earlier, skippableJobs }) {
  const jobs = await readJobs({ read, repo, id: earlier.id });
  must(jobs.length > 0, "the earlier run has no jobs");
  const succeededJobs = new Set(
    jobs.filter(({ conclusion }) => conclusion === "success").map(({ name }) => name),
  );
  const isSkippable = (name) =>
    skippableJobs.has(name.replace(/ \(.*\)$/u, "")) ||
    name.endsWith(RUN_CHECKS_MERGE_QUEUE_ONLY_SUFFIX) ||
    isRunChecksAlternateModeSkip(name, succeededJobs);
  const missing = jobs.filter(
    ({ name, conclusion }) =>
      conclusion !== "success" && !(conclusion === "skipped" && isSkippable(name)),
  );
  must(
    missing.length === 0,
    `the earlier run did not complete: ${missing.map(({ name }) => name).join(", ")}`,
  );
}

export async function detectEarlierPass({ read, env, event, trusted, options, now }) {
  const queue = await readQueue({ read, env, event });
  const { earlier, olderRuns } = await readEarlierRun({ read, ...queue });
  const facts = {
    read,
    ...queue,
    ...options,
    earlier,
    olderRuns,
    trusted,
    now,
    ownPrefix: `${env.GITHUB_REPOSITORY}/`,
  };
  requireSource(facts);
  requirePass(facts);
  const tested = await requireSameFiles(facts);
  await requireSameVersions({ ...facts, tested });
  await requireOneBase(facts);
  await requireNoFailure(facts);
  await requireEveryJob(facts);
  return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${earlier.id}`;
}

async function main(env) {
  let runUrl = "";
  try {
    const call = budgetedClient(env);
    runUrl = await detectEarlierPass({
      read: (path) => call("GET", path),
      env,
      event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")),
      trusted: loadTrustedList(trustedListPath(env)).ids,
      options: readOptions(env),
      now: Date.now(),
    });
    process.stdout.write(
      `::notice title=Earlier pass::The same files passed the same checks in ${runUrl}. The other jobs are skipped.\n`,
    );
  } catch (error) {
    process.stdout.write(
      `::notice title=Earlier pass::Everything runs: ${workflowCommands.escapeData(error.message)}.\n`,
    );
  }
  appendFileSync(env.GITHUB_OUTPUT, `run-url=${runUrl}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.env);
}
