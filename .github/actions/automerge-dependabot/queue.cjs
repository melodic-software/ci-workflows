// @ts-check
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  CHECK_CONCLUSIONS,
  GATE_REASONS,
  GATE_STATES,
  MERGE_OUTCOMES,
  MERGE_RESULTS,
  MERGE_STRATEGIES,
} = require("./constants.cjs");
const { errorMessage } = require("./http-status.cjs");
const { createMergeOps } = require("./merge-ops.cjs");
const { isDependabot } = require("./pull-facts.cjs");
const {
  AUTOMATION_CONFIG_PATH,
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

/** @import { ActionCore, CheckRun, Failure, GateEnvironment, GateInputs, GitHubClient, Log, MergeOutcome, MergeStrategy, MergeVariables, ProveReview, PullQuery, PullReader, PullRequest, RepositoryRef, ResolvedPolicy, StandardsPolicy } from "./types.ts" */
/** @typedef {PullReader & { core: ActionCore }} QueueJob */
/** @typedef {ReturnType<typeof createMergeOps>} MergeOps */
/** @typedef {{ github: GitHubClient, app: GitHubClient, repo: RepositoryRef, core: Log, pr: PullRequest }} QueueTarget */
/** @typedef {{ ops: MergeOps, pr: PullRequest, appSlug: string | undefined, variables: MergeVariables }} MergeAttempt */
/** @typedef {(typeof MERGE_RESULTS)[keyof typeof MERGE_RESULTS]} MergeResult */
/** @typedef {{ repository: { autoMergeAllowed?: boolean, pullRequest: { isInMergeQueue: boolean, mergeQueue?: { id: string } | null } | null } | null }} QueueState */

/** @param {string} workspace @param {string} relativePath @returns {{ content: string } | Failure} */
function readOptionalWorkspaceFile(workspace, relativePath) {
  try {
    return { content: fs.readFileSync(path.join(workspace, relativePath), "utf8") };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { content: "" };
    return { failure: `${relativePath} could not be read: ${errorMessage(error)}` };
  }
}

/** @param {string} workspace @param {() => StandardsPolicy} readStandards @returns {StandardsPolicy} */
function readWorkspacePolicy(workspace, readStandards) {
  const automation = readOptionalWorkspaceFile(workspace, AUTOMATION_CONFIG_PATH);
  if ("failure" in automation) return automation;
  const config = hasAutomationStandardsRepository(automation.content)
    ? automation
    : readOptionalWorkspaceFile(workspace, SOURCE_CONTROL_PATH);
  if ("failure" in config) return config;
  const named = standardsNamed(config.content);
  return named.failure ? { failure: named.failure } : readStandards();
}

/** @param {string} workspace @param {string | undefined} lockfile @returns {{ names?: string[] } | Failure} */
function readLockedRuntime(workspace, lockfile) {
  if (!lockfile) return {};
  try {
    /** @type {{ packages: Record<string, { dev?: boolean }> }} */
    const { packages } = JSON.parse(fs.readFileSync(path.join(workspace, lockfile), "utf8"));
    const names = Object.entries(packages)
      .filter(([key, entry]) => key && !entry.dev)
      .map(([key]) => key.split("node_modules/").pop() ?? key);
    return { names };
  } catch (error) {
    return {
      failure: `${lockfile} is not a readable npm lockfile: ${errorMessage(error)}`,
    };
  }
}

const CI_STATUS = "CI Status";
/** @type {ReadonlySet<CheckRun["conclusion"]>} */
const FAILED_CI_CONCLUSIONS = new Set([
  CHECK_CONCLUSIONS.FAILURE,
  CHECK_CONCLUSIONS.TIMED_OUT,
  CHECK_CONCLUSIONS.CANCELLED,
]);
const MISSING_WORKFLOWS = /without `?workflows`? permission/iu;
const ALREADY_MERGEABLE = /is in (clean|unstable) status/iu;

const QUEUE_STATE = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    autoMergeAllowed
    pullRequest(number: $number) {
      isInMergeQueue
      mergeQueue { id }
    }
  }
}`;

/** @param {string | undefined} login @param {string | undefined} appSlug */
const isApp = (login, appSlug) => String(login ?? "").replace(/\[bot\]$/u, "") === appSlug;

/** @param {QueueTarget} target */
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
    core.warning(`Could not refresh stale failed #${pr.number}: ${errorMessage(error)}`);
    return false;
  }
}

/** @param {GitHubClient} github @param {RepositoryRef} repo @param {string} sha */
async function latestCiStatus(github, repo, sha) {
  const runs = await github.paginate(github.rest.checks.listForRef, {
    ...repo,
    ref: sha,
    check_name: CI_STATUS,
    filter: "latest",
    per_page: 100,
  });
  /** @type {CheckRun | null} */
  let newest = null;
  for (const run of runs) {
    if (newest && newest.id > run.id) continue;
    newest = run;
  }
  return newest;
}

/** @param {Log} core @param {PullRequest} pr @param {string} message @param {string | undefined} appSlug */
function warnArmFailure(core, pr, message, appSlug) {
  const appName = appSlug || "merge app";
  if (MISSING_WORKFLOWS.test(message)) {
    core.warning(
      `${appName} lacks workflows: write, so #${pr.number} was not queued: it changes a workflow file. Enable workflows: write on the ${appName} App and accept it on the installation. (${message})`,
    );
  } else {
    core.warning(`Could not queue #${pr.number}: ${message}`);
  }
}

/** @param {QueueState | null | undefined} state @returns {MergeStrategy} */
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

/** @param {MergeAttempt} attempt @returns {Promise<MergeResult>} */
async function applyMergeQueue({ ops, pr, appSlug, variables }) {
  if (pr.auto_merge && isApp(pr.auto_merge.enabled_by?.login, appSlug)) {
    await ops.enqueue(variables);
    return MERGE_RESULTS.QUEUED;
  }
  if (pr.auto_merge) await ops.disarm(pr.node_id);
  try {
    await ops.armQueue(variables);
  } catch (error) {
    if (!ALREADY_MERGEABLE.test(errorMessage(error))) throw error;
    await ops.enqueue(variables);
  }
  return MERGE_RESULTS.QUEUED;
}

/** @param {MergeAttempt} attempt @returns {Promise<MergeResult>} */
async function applyAutoMerge({ ops, pr, appSlug, variables }) {
  if (pr.auto_merge && isApp(pr.auto_merge.enabled_by?.login, appSlug)) {
    await ops.mergeSquash(variables);
    return MERGE_RESULTS.MERGED;
  }
  if (pr.auto_merge) await ops.disarm(pr.node_id);
  try {
    await ops.armSquash(variables);
    return MERGE_RESULTS.ARMED;
  } catch (armError) {
    if (armError == null || MISSING_WORKFLOWS.test(errorMessage(armError))) throw armError;
    try {
      await ops.mergeSquash(variables);
      return MERGE_RESULTS.MERGED;
    } catch {
      throw armError;
    }
  }
}

/** @param {MergeAttempt} attempt @returns {Promise<MergeResult>} */
async function applyDirectSquash({ ops, variables }) {
  await ops.mergeSquash(variables);
  return MERGE_RESULTS.MERGED;
}

const MERGE_STRATEGY_HANDLERS = Object.freeze({
  [MERGE_STRATEGIES.MERGE_QUEUE]: applyMergeQueue,
  [MERGE_STRATEGIES.AUTO_MERGE]: applyAutoMerge,
  [MERGE_STRATEGIES.DIRECT_SQUASH]: applyDirectSquash,
});

/** @param {Log} core @param {PullRequest} pr @param {MergeStrategy} strategyName @param {MergeResult} outcome */
function logMergeSuccess(core, pr, strategyName, outcome) {
  if (strategyName === MERGE_STRATEGIES.MERGE_QUEUE) {
    core.info(`Queued #${pr.number} at ${pr.head.sha}.`);
    return;
  }
  const verb = outcome === MERGE_RESULTS.MERGED ? "Squash-merged" : "Armed auto-merge for";
  core.info(`${verb} #${pr.number} at ${pr.head.sha} (${strategyName}).`);
}

/** @param {{ prQuery: PullQuery, pr: PullRequest, inputs: GateInputs, policyFailure?: string, proveReview?: ProveReview }} options */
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
  if (updates === null) return GATE_REASONS.NO_METADATA;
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

/** @param {{ ops: MergeOps, core: Log, pr: PullRequest, reason: string }} target @returns {Promise<MergeOutcome>} */
async function refusePull({ ops, core, pr, reason }) {
  core.notice(`#${pr.number} left alone: ${reason}.`);
  if (pr.auto_merge) {
    try {
      await ops.disarm(pr.node_id);
      core.notice(`Disarmed the auto-merge armed on an earlier head of #${pr.number}.`);
    } catch (error) {
      core.warning(`Could not disarm #${pr.number}, which fails the gate: ${errorMessage(error)}`);
      return MERGE_OUTCOMES.FAILED;
    }
  }
  return MERGE_OUTCOMES.SKIPPED;
}

/** @param {Omit<MergeAttempt, "variables"> & { core: Log, strategy: MergeStrategy }} target @returns {Promise<MergeOutcome>} */
async function mergePull({ ops, core, pr, strategy, appSlug }) {
  const variables = { id: pr.node_id, head: pr.head.sha };
  let outcome;
  try {
    outcome = await MERGE_STRATEGY_HANDLERS[strategy]({ ops, pr, appSlug, variables });
  } catch (error) {
    warnArmFailure(core, pr, errorMessage(error), appSlug);
    return MERGE_OUTCOMES.FAILED;
  }
  logMergeSuccess(core, pr, strategy, outcome);
  return MERGE_OUTCOMES.QUEUED;
}

/** @param {QueueTarget & { policy: ResolvedPolicy, appSlug: string | undefined }} target @returns {Promise<MergeOutcome>} */
async function queueOne({ github, app, repo, core, pr, policy, appSlug }) {
  const ops = createMergeOps(app);
  const prQuery = { github, context: { repo }, pullNumber: pr.number };
  const reason =
    "failure" in policy ? policy.failure : await skipReason({ prQuery, pr, inputs: policy.inputs });
  if (reason) return refusePull({ ops, core, pr, reason });
  const ci = await latestCiStatus(github, repo, pr.head.sha);
  if (ci?.status !== GATE_STATES.COMPLETED || ci.conclusion !== CHECK_CONCLUSIONS.SUCCESS) {
    if (ci?.status === GATE_STATES.COMPLETED && FAILED_CI_CONCLUSIONS.has(ci.conclusion)) {
      await tryRefreshStaleFailedPr({ github, app, repo, core, pr });
    }
    core.notice(
      `#${pr.number} not queued yet: ${CI_STATUS} on ${pr.head.sha} is ${ci ? (ci.conclusion ?? ci.status) : "missing"}.`,
    );
    return MERGE_OUTCOMES.SKIPPED;
  }
  /** @type {QueueState} */
  const state = await github.graphql(QUEUE_STATE, {
    ...repo,
    number: pr.number,
  });
  if (state?.repository?.pullRequest?.isInMergeQueue) {
    core.info(`#${pr.number} is already in the merge queue.`);
    return MERGE_OUTCOMES.SKIPPED;
  }
  return mergePull({ ops, core, pr, strategy: resolveMergeStrategy(state), appSlug });
}

/** @param {GateEnvironment} env @param {RepositoryRef} repo @param {() => StandardsPolicy} readStandards */
function readQueueInputs(env, repo, readStandards) {
  if (env.GITHUB_WORKSPACE === undefined) return { failure: "GITHUB_WORKSPACE is missing" };
  const policy = readWorkspacePolicy(env.GITHUB_WORKSPACE, readStandards);
  const locked = readLockedRuntime(env.GITHUB_WORKSPACE, env.REVIEW_ONLY_LOCKFILE);
  if ("failure" in policy) return policy;
  if ("failure" in locked) return locked;
  const inputs = callerInputs(env);
  if (locked.names) inputs.reviewOnly = JSON.stringify(locked.names);
  return resolvePolicyInputs(inputs, policy.text, `${repo.owner}/${repo.repo}`);
}

/** @param {QueueJob & { app: GitHubClient, env: GateEnvironment, readStandards?: () => StandardsPolicy }} options */
async function runQueue({
  github,
  app,
  context,
  core,
  env,
  readStandards = () => readStandardsPolicy(env),
}) {
  const repo = context.repo;
  const policy = readQueueInputs(env, repo, readStandards);
  const counts = { queued: 0, skipped: 0, failed: 0 };
  let pulls;
  try {
    pulls = await github.paginate(github.rest.pulls.list, {
      ...repo,
      state: GATE_STATES.OPEN,
      per_page: 100,
    });
  } catch (error) {
    const message = `Could not list open pull requests: ${errorMessage(error)}`;
    core.warning(message);
    core.setFailed?.(message);
    return counts;
  }
  for (const pr of pulls.filter(isDependabot)) {
    try {
      const target = { github, app, repo, core, pr, appSlug: env.APP_SLUG };
      const outcome = await queueOne({ ...target, policy });
      counts[outcome] += 1;
    } catch (error) {
      core.warning(`Could not check #${pr.number}: ${errorMessage(error)}`);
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

/** @param {QueueJob} options */
async function checkOpenDependabotPrs({ github, context, core }) {
  const pulls = await github.paginate(github.rest.pulls.list, {
    ...context.repo,
    state: GATE_STATES.OPEN,
    per_page: 100,
  });
  const hasOpen = pulls.some((pr) => pr && isDependabot(pr));
  core.setOutput("has-open-dependabot-prs", String(hasOpen));
  return hasOpen;
}

/** @param {QueueJob & { getOctokit: (token: string) => GitHubClient, env?: GateEnvironment }} options */
async function runQueueWithBudget({ github, getOctokit, context, core, env = process.env }) {
  if (!env.APP_TOKEN) throw new Error("APP_TOKEN is missing");
  /** @type {typeof import("../report-api-budget/api-budget.cjs")} */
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
