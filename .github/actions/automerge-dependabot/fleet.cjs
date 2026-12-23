"use strict";

const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);
const { fileRefusal } = require("./changed-files.cjs");
const {
  DEPENDABOT_ID,
  readBasePolicy,
  readStandardsPolicy,
  resolvePolicyInputs,
} = require("./gate.cjs");
const {
  CI_STATUS,
  MERGE_STRATEGIES,
  createMergeOps,
  mergePull,
  refusePull,
  skipReason,
} = require("./queue.cjs");

const REPOSITORY = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/u;
// https://docs.github.com/en/graphql/reference/enums#mergestatestatus
const READY_STATES = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);
const STATE_READS = 4;
const STATE_WAIT_MS = 5000;
const HOLD_LABELS = new Set(["do-not-merge", "needs-human"]);
const QUEUE_TRIES = 2;
const QUEUE_REMOVAL = "RemovedFromMergeQueueEvent";
const MERGE_STATE = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      isInMergeQueue
      mergeStateStatus
      timelineItems(last: ${QUEUE_TRIES}, itemTypes: [PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes { __typename }
      }
    }
  }
}`;
const SILENT = Object.freeze({
  debug: () => {},
  info: () => {},
  notice: () => {},
  warn: () => {},
  warning: () => {},
  error: () => {},
});

class RepositoryFailure extends Error {}

async function read(operation, fn) {
  try {
    return await fn();
  } catch (error) {
    throw new RepositoryFailure(describeApiFailure(operation, error));
  }
}

const listOpenDependabotPulls = async (github, repo) => {
  const pulls = await github.paginate(github.rest.pulls.list, {
    ...repo,
    state: "open",
    per_page: 100,
  });
  return pulls.filter((pull) => pull.user?.id === DEPENDABOT_ID);
};

function parseRepositories(text, owner) {
  const names = String(text ?? "")
    .split(/[\s,]+/u)
    .filter(Boolean);
  if (names.length === 0) return { failure: "The repository list is empty." };
  const invalid = names.find((name) => REPOSITORY.exec(name)?.[1] !== owner);
  return invalid
    ? { failure: `${invalid} is not a repository of ${owner}.` }
    : { names: [...new Set(names)] };
}

async function listTargets({ github, core, env }) {
  const { names, failure } = parseRepositories(env.REPOSITORIES, env.OWNER);
  if (failure) {
    core.setFailed(failure);
    return;
  }
  const include = [];
  for (const repository of names) {
    const [, owner, repo] = REPOSITORY.exec(repository);
    let open;
    try {
      open = (await listOpenDependabotPulls(github, { owner, repo })).length;
      core.info(`${repository}: ${open} open Dependabot pull request(s).`);
    } catch (error) {
      core.warning(
        `${repository}: ${describeApiFailure("list pull requests", error)}; its own job tries again.`,
      );
    }
    if (open !== 0) include.push({ repository, name: repo });
  }
  core.setOutput("matrix", JSON.stringify({ include }));
  core.setOutput("has-work", String(include.length > 0));
}

async function readPolicy({ github, repo, branch, readStandards, env }) {
  const { data: rules } = await read("read branch rules", () =>
    github.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", {
      ...repo,
      branch,
      per_page: 100,
    }),
  );
  const strategy = rules.some((rule) => rule.type === "merge_queue")
    ? MERGE_STRATEGIES.MERGE_QUEUE
    : MERGE_STRATEGIES.DIRECT_SQUASH;
  const requiresCi = rules.some(
    (rule) =>
      rule.type === "required_status_checks" &&
      rule.parameters?.required_status_checks?.some(
        (check) => check.context === CI_STATUS,
      ),
  );
  if (!requiresCi) {
    return { strategy, failure: `${branch} does not require ${CI_STATUS}` };
  }
  const policy = await readBasePolicy({
    github,
    context: { repo },
    pr: { base: { sha: branch } },
    env,
    readStandards,
  });
  if (policy.failure) return { strategy, failure: policy.failure };
  return {
    strategy,
    ...resolvePolicyInputs(
      { publisherAllowlist: "", packageAutoMerge: "true", reviewOnly: "[]" },
      policy.text,
      `${repo.owner}/${repo.repo}`,
    ),
  };
}

async function readMergeState({ github, repo, pr, sleep }) {
  let state;
  for (let reads = 1; reads <= STATE_READS; reads += 1) {
    if (reads > 1) await sleep(STATE_WAIT_MS);
    const data = await github.graphql(MERGE_STATE, {
      ...repo,
      number: pr.number,
    });
    state = data.repository.pullRequest;
    if (state.mergeStateStatus !== "UNKNOWN") break;
  }
  return state;
}

const queueRefused = ({ timelineItems: { nodes } }) =>
  nodes.length === QUEUE_TRIES &&
  nodes.every((item) => item.__typename === QUEUE_REMOVAL);

async function waitReason({ github, repo, pr, branch, sleep }) {
  if (pr.draft) return "it is a draft";
  if (pr.base.ref !== branch) return `it does not target ${branch}`;
  const state = await readMergeState({ github, repo, pr, sleep });
  if (state.isInMergeQueue) return "it is already in the merge queue";
  if (queueRefused(state)) {
    return `the merge queue removed it ${QUEUE_TRIES} times since its last push`;
  }
  return READY_STATES.has(state.mergeStateStatus)
    ? ""
    : `its merge state is ${state.mergeStateStatus}`;
}

function holdReason(pr) {
  const hold = pr.labels.find((label) => HOLD_LABELS.has(label.name));
  return hold ? `the label ${hold.name} holds it` : "";
}

async function handlePull({ pr, log, policy, dryRun, appSlug, ...target }) {
  const { github, repo } = target;
  const ops = createMergeOps(github);
  const refusal =
    holdReason(pr) ||
    (await skipReason({
      prQuery: { github, context: { repo }, pullNumber: pr.number },
      pr,
      inputs: policy.inputs,
      policyFailure: policy.failure,
    })) ||
    (await fileRefusal({ github, repo, pr }));
  if (refusal) {
    if (!dryRun) return refusePull({ ops, core: log, pr, reason: refusal });
    log.notice(
      `Dry run: would leave #${pr.number} alone${pr.auto_merge ? " and disarm it" : ""}: ${refusal}.`,
    );
    return "skipped";
  }
  const wait = await waitReason({ pr, ...target });
  if (wait) {
    log.notice(`#${pr.number} waits: ${wait}.`);
    return "skipped";
  }
  if (dryRun) {
    log.notice(
      `Dry run: would merge #${pr.number} at ${pr.head.sha} (${policy.strategy}).`,
    );
    return "queued";
  }
  return mergePull({
    ops,
    core: log,
    pr,
    strategy: policy.strategy,
    appSlug,
  });
}

async function reportCounts({ core, repository, counts, dryRun }) {
  const { queued, skipped, failed } = counts;
  core.info(
    `${repository}: ${queued} ${dryRun ? "would merge" : "merged or queued"}, ${skipped} left alone, ${failed} failed.`,
  );
  await core.summary
    .addRaw(
      `| Repository${dryRun ? " (dry run)" : ""} | ${dryRun ? "Would merge" : "Merged or queued"} | Left alone | Failed |\n| --- | --- | --- | --- |\n`,
    )
    .addRaw(`| ${repository} | ${queued} | ${skipped} | ${failed} |\n`)
    .write();
  if (failed > 0) {
    core.setFailed(
      `${repository}: ${failed} Dependabot pull request(s) could not be handled.`,
    );
  }
}

async function handleRepository({ github, core, env, readStandards, sleep }) {
  const repository = env.REPOSITORY;
  const [, owner, name] = REPOSITORY.exec(repository);
  const repo = { owner, repo: name };
  const dryRun = env.DRY_RUN !== "false";
  // Octokit prints the path of a failed request, which holds a pull request number:
  // https://github.com/octokit/plugin-request-log.js/blob/main/src/index.ts
  github.log = SILENT;
  const { data: about } = await read("read the repository", () =>
    github.rest.repos.get(repo),
  );
  const isPublic = about.visibility === "public";
  const log = isPublic ? core : SILENT;
  const branch = about.default_branch;
  const policy = await readPolicy({ github, repo, branch, readStandards, env });
  if (policy.failure) {
    core.warning(
      `${repository}: no pull request can merge: ${isPublic ? policy.failure : "its rules or its Dependabot policy do not allow it"}.`,
    );
  }
  const pulls = await read("list pull requests", () =>
    listOpenDependabotPulls(github, repo),
  );
  const counts = { queued: 0, skipped: 0, failed: 0 };
  for (const pr of pulls) {
    try {
      const outcome = await handlePull({
        github,
        repo,
        pr,
        log,
        policy,
        branch,
        dryRun,
        appSlug: env.APP_SLUG,
        sleep,
      });
      counts[outcome] += 1;
    } catch (error) {
      log.warning(
        `#${pr.number}: ${describeApiFailure("a GitHub API call", error)}.`,
      );
      counts.failed += 1;
    }
  }
  await reportCounts({ core, repository, counts, dryRun });
  return counts;
}

async function runRepository({
  github,
  core,
  env,
  readStandards = readStandardsPolicy,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  try {
    return await handleRepository({ github, core, env, readStandards, sleep });
  } catch (error) {
    core.setFailed(
      `${env.REPOSITORY}: ${error instanceof RepositoryFailure ? error.message : `stopped on an unexpected ${error?.name ?? "error"}`}.`,
    );
    return undefined;
  }
}

module.exports = { HOLD_LABELS, listTargets, runRepository };
