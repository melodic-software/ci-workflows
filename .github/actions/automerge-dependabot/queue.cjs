"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  AUTOMATION_CONFIG_PATH,
  DEPENDABOT_ID,
  SOURCE_CONTROL_PATH,
  callerInputs,
  gateFailure,
  hasAutomationStandardsRepository,
  listPrChangedFilePaths,
  listPrComments,
  listPrCommits,
  parseCommitMetadata,
  proveDependabotReview,
  readStandardsPolicy,
  resolvePolicyInputs,
  standardsNamed,
} = require("./gate.cjs");

function readOptionalWorkspaceFile(workspace, relativePath) {
  try {
    return { content: fs.readFileSync(path.join(workspace, relativePath), "utf8") };
  } catch (error) {
    if (error.code === "ENOENT") return { content: "" };
    return { failure: `${relativePath} could not be read: ${error.message}` };
  }
}

function readWorkspacePolicy(workspace, readStandards) {
  const automation = readOptionalWorkspaceFile(workspace, AUTOMATION_CONFIG_PATH);
  if (automation.failure) return automation;
  if (hasAutomationStandardsRepository(automation.content)) {
    const named = standardsNamed(automation.content);
    return named.failure ? named : readStandards();
  }
  const sourceControl = readOptionalWorkspaceFile(workspace, SOURCE_CONTROL_PATH);
  if (sourceControl.failure) return sourceControl;
  const named = standardsNamed(sourceControl.content);
  return named.failure ? named : readStandards();
}

function readLockedRuntime(workspace, lockfile) {
  if (!lockfile) return {};
  try {
    const { packages } = JSON.parse(fs.readFileSync(path.join(workspace, lockfile), "utf8"));
    const names = Object.entries(packages)
      .filter(([key, entry]) => key && !entry.dev)
      .map(([key]) => key.split("node_modules/").pop());
    return { names };
  } catch (error) {
    return {
      failure: `${lockfile} is not a readable npm lockfile: ${error.message}`,
    };
  }
}

const CI_STATUS = "CI Status";
const FAILED_CI_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled"]);
const MISSING_WORKFLOWS = /without `?workflows`? permission/iu;
const ALREADY_MERGEABLE = /is in (clean|unstable) status/iu;

const MERGE_STRATEGIES = Object.freeze({
  MERGE_QUEUE: "merge-queue",
  AUTO_MERGE: "auto-merge",
  DIRECT_SQUASH: "direct-squash",
});

const ARM = `mutation($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const ARM_SQUASH = `mutation($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const ENQUEUE = `mutation($id: ID!, $head: GitObjectID!) {
  enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const MERGE_SQUASH = `mutation($id: ID!, $head: GitObjectID!) {
  mergePullRequest(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const DISARM = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: {pullRequestId: $id}) { clientMutationId }
}`;
const QUEUE_STATE = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    autoMergeAllowed
    pullRequest(number: $number) {
      isInMergeQueue
      mergeQueue { id }
    }
  }
}`;

const isApp = (login, appSlug) => String(login ?? "").replace(/\[bot\]$/u, "") === appSlug;

async function tryRefreshStaleFailedPr({ github, app, repo, core, pr }) {
  if (
    typeof github?.rest?.repos?.compareCommitsWithBasehead !== "function" ||
    typeof app?.rest?.pulls?.updateBranch !== "function" ||
    !pr.base?.ref
  ) {
    return false;
  }
  try {
    const { data: cmp } = await github.rest.repos.compareCommitsWithBasehead({
      ...repo,
      basehead: `${pr.base.ref}...${pr.head.sha}`,
    });
    if (!(cmp?.behind_by > 0)) return false;
    await app.rest.pulls.updateBranch({
      ...repo,
      pull_number: pr.number,
      expected_head_sha: pr.head.sha,
    });
    core.info(
      `Refreshed stale failed #${pr.number} (${cmp.behind_by} commit(s) behind ${pr.base.ref}).`,
    );
    return true;
  } catch (error) {
    core.warning(`Could not refresh stale failed #${pr.number}: ${error.message}`);
    return false;
  }
}

async function latestCiStatus(github, repo, sha) {
  const runs = await github.paginate(github.rest.checks.listForRef, {
    ...repo,
    ref: sha,
    check_name: CI_STATUS,
    filter: "latest",
    per_page: 100,
  });
  return runs.reduce((newest, run) => (newest?.id > run.id ? newest : run), null);
}

function warnArmFailure(core, pr, error, appSlug) {
  const appName = appSlug || "merge app";
  if (MISSING_WORKFLOWS.test(error.message)) {
    core.warning(
      `${appName} lacks workflows: write, so #${pr.number} was not queued: it changes a workflow file. Enable workflows: write on the ${appName} App and accept it on the installation. (${error.message})`,
    );
  } else {
    core.warning(`Could not queue #${pr.number}: ${error.message}`);
  }
}

function resolveMergeStrategy(state) {
  const repository = state?.repository;
  const pullRequest = repository?.pullRequest;
  const autoMergeAllowed = repository?.autoMergeAllowed ?? true;
  if (pullRequest && Object.hasOwn(pullRequest, "mergeQueue")) {
    if (pullRequest.mergeQueue?.id) return MERGE_STRATEGIES.MERGE_QUEUE;
    return autoMergeAllowed ? MERGE_STRATEGIES.AUTO_MERGE : MERGE_STRATEGIES.DIRECT_SQUASH;
  }
  if (!autoMergeAllowed) {
    return MERGE_STRATEGIES.DIRECT_SQUASH;
  }
  return MERGE_STRATEGIES.MERGE_QUEUE;
}

function createMergeOps(app) {
  return {
    armQueue: (variables) => app.graphql(ARM, variables),
    armSquash: (variables) => app.graphql(ARM_SQUASH, variables),
    enqueue: (variables) => app.graphql(ENQUEUE, variables),
    mergeSquash: (variables) => app.graphql(MERGE_SQUASH, variables),
    disarm: (id) => app.graphql(DISARM, { id }),
  };
}

async function applyMergeQueue({ ops, pr, appSlug, variables }) {
  if (pr.auto_merge && isApp(pr.auto_merge.enabled_by?.login, appSlug)) {
    await ops.enqueue(variables);
    return "queued";
  }
  if (pr.auto_merge) await ops.disarm(pr.node_id);
  try {
    await ops.armQueue(variables);
  } catch (error) {
    if (!ALREADY_MERGEABLE.test(error.message)) throw error;
    await ops.enqueue(variables);
  }
  return "queued";
}

async function applyAutoMerge({ ops, pr, appSlug, variables }) {
  if (pr.auto_merge && isApp(pr.auto_merge.enabled_by?.login, appSlug)) {
    await ops.mergeSquash(variables);
    return "merged";
  }
  if (pr.auto_merge) await ops.disarm(pr.node_id);
  try {
    await ops.armSquash(variables);
    return "armed";
  } catch (armError) {
    if (MISSING_WORKFLOWS.test(armError.message)) throw armError;
    try {
      await ops.mergeSquash(variables);
      return "merged";
    } catch {
      throw armError;
    }
  }
}

async function applyDirectSquash({ ops, variables }) {
  await ops.mergeSquash(variables);
  return "merged";
}

const MERGE_STRATEGY_HANDLERS = Object.freeze({
  [MERGE_STRATEGIES.MERGE_QUEUE]: applyMergeQueue,
  [MERGE_STRATEGIES.AUTO_MERGE]: applyAutoMerge,
  [MERGE_STRATEGIES.DIRECT_SQUASH]: applyDirectSquash,
});

function logMergeSuccess(core, pr, strategyName, outcome) {
  if (strategyName === MERGE_STRATEGIES.MERGE_QUEUE) {
    core.info(`Queued #${pr.number} at ${pr.head.sha}.`);
    return;
  }
  const verb = outcome === "merged" ? "Squash-merged" : "Armed auto-merge for";
  core.info(`${verb} #${pr.number} at ${pr.head.sha} (${strategyName}).`);
}

async function skipReason({
  prQuery,
  pr,
  inputs,
  policyFailure = "",
  proveReview = () =>
    proveDependabotReview({
      github: prQuery.github,
      repo: prQuery.context.repo,
      pr,
    }),
}) {
  if (policyFailure) return policyFailure;
  const commits = await listPrCommits(prQuery);
  const updates = parseCommitMetadata(commits.at(-1)?.commit?.message, pr.head.ref);
  if (updates === null) return "its head commit carries no readable Dependabot metadata";
  return gateFailure({
    pr,
    updates,
    listCommits: async () => commits,
    listComments: listPrComments(prQuery),
    listFiles: () => listPrChangedFilePaths(prQuery),
    proveReview,
    inputs,
  });
}

async function refusePull({ ops, core, pr, reason }) {
  core.notice(`#${pr.number} left alone: ${reason}.`);
  // Only a push by someone without write access turns auto-merge off, so an earlier arm stays:
  // https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request#about-auto-merge
  if (pr.auto_merge) {
    try {
      await ops.disarm(pr.node_id);
      core.notice(`Disarmed the auto-merge armed on an earlier head of #${pr.number}.`);
    } catch (error) {
      core.warning(`Could not disarm #${pr.number}, which fails the gate: ${error.message}`);
      return "failed";
    }
  }
  return "skipped";
}

async function mergePull({ ops, core, pr, strategy, appSlug }) {
  const variables = { id: pr.node_id, head: pr.head.sha };
  let outcome;
  try {
    outcome = await MERGE_STRATEGY_HANDLERS[strategy]({
      ops,
      pr,
      appSlug,
      variables,
    });
  } catch (error) {
    warnArmFailure(core, pr, error, appSlug);
    return "failed";
  }
  logMergeSuccess(core, pr, strategy, outcome);
  return "queued";
}

async function queueOne({ github, app, repo, core, pr, inputs, policyFailure, appSlug }) {
  const ops = createMergeOps(app);
  const prQuery = { github, context: { repo }, pullNumber: pr.number };
  const reason = await skipReason({ prQuery, pr, inputs, policyFailure });
  if (reason) return refusePull({ ops, core, pr, reason });
  const ci = await latestCiStatus(github, repo, pr.head.sha);
  if (ci?.status !== "completed" || ci.conclusion !== "success") {
    if (ci?.status === "completed" && FAILED_CI_CONCLUSIONS.has(ci.conclusion)) {
      await tryRefreshStaleFailedPr({ github, app, repo, core, pr });
    }
    core.notice(
      `#${pr.number} not queued yet: ${CI_STATUS} on ${pr.head.sha} is ${ci ? (ci.conclusion ?? ci.status) : "missing"}.`,
    );
    return "skipped";
  }
  const state = await github.graphql(QUEUE_STATE, {
    ...repo,
    number: pr.number,
  });
  if (state?.repository?.pullRequest?.isInMergeQueue) {
    core.info(`#${pr.number} is already in the merge queue.`);
    return "skipped";
  }
  return mergePull({
    ops,
    core,
    pr,
    strategy: resolveMergeStrategy(state),
    appSlug,
  });
}

async function runQueue({
  github,
  app,
  context,
  core,
  env,
  readStandards = () => readStandardsPolicy(env),
}) {
  const repo = context.repo;
  const policy = readWorkspacePolicy(env.GITHUB_WORKSPACE, readStandards);
  const locked = readLockedRuntime(env.GITHUB_WORKSPACE, env.REVIEW_ONLY_LOCKFILE);
  const rawInputs = callerInputs(env);
  if (locked.names) rawInputs.reviewOnly = JSON.stringify(locked.names);
  const readFailure = policy.failure ?? locked.failure;
  const resolved = readFailure
    ? { failure: readFailure }
    : resolvePolicyInputs(rawInputs, policy.text, `${repo.owner}/${repo.repo}`);
  const policyFailure = resolved.failure ?? "";
  const inputs = resolved.inputs ?? rawInputs;
  const counts = { queued: 0, skipped: 0, failed: 0 };
  let pulls;
  try {
    pulls = await github.paginate(github.rest.pulls.list, {
      ...repo,
      state: "open",
      per_page: 100,
    });
  } catch (error) {
    const message = `Could not list open pull requests: ${error.message}`;
    core.warning(message);
    core.setFailed?.(message);
    return counts;
  }
  for (const pr of pulls.filter((pull) => pull.user?.id === DEPENDABOT_ID)) {
    try {
      counts[
        await queueOne({
          github,
          app,
          repo,
          core,
          pr,
          inputs,
          policyFailure,
          appSlug: env.APP_SLUG,
        })
      ] += 1;
    } catch (error) {
      core.warning(`Could not check #${pr.number}: ${error.message}`);
      counts.failed += 1;
    }
  }
  const summary = `Dependabot queue: ${counts.queued} queued, ${counts.skipped} skipped, ${counts.failed} failed.`;
  core.notice(summary);
  if (counts.failed > 0) {
    core.setFailed?.(summary);
  }
  return counts;
}

async function checkOpenDependabotPrs({ github, context, core }) {
  const pulls = await github.paginate(github.rest.pulls.list, {
    ...context.repo,
    state: "open",
    per_page: 100,
  });
  const hasOpen = pulls.some((pr) => pr?.user?.id === DEPENDABOT_ID);
  core.setOutput("has-open-dependabot-prs", String(hasOpen));
  return hasOpen;
}

async function runQueueWithBudget({ github, getOctokit, context, core, env = process.env }) {
  const budget = require(path.join(__dirname, "..", "report-api-budget", "api-budget.cjs"));
  const app = getOctokit(env.APP_TOKEN);
  budget.watch(github, "github-token");
  budget.watch(app, "release-app-token");
  return await runQueue({ github, app, context, core, env });
}

module.exports = {
  CI_STATUS,
  MERGE_STRATEGIES,
  checkOpenDependabotPrs,
  createMergeOps,
  isApp,
  mergePull,
  resolveMergeStrategy,
  runQueue,
  runQueueWithBudget,
  skipReason,
};
