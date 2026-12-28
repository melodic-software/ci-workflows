// @ts-check
"use strict";

const { GATE_REASONS, MERGE_OUTCOMES, MERGE_STRATEGIES } = require("./constants.cjs");
const { errorMessage } = require("./http-status.cjs");
const { createMergeOps } = require("./merge-ops.cjs");
const {
  gateFailure,
  listPrChangedFilePaths,
  listPrComments,
  listPrCommits,
  parseCommitMetadata,
} = require("./gate.cjs");

/** @import { GateInputs, Log, MergeOutcome, MergeStrategy, MergeVariables, ProveReview, PullQuery, PullRequest } from "./types.ts" */
/** @typedef {ReturnType<typeof createMergeOps>} MergeOps */
/** @typedef {{ ops: MergeOps, pr: PullRequest, appSlug: string | undefined, variables: MergeVariables }} MergeAttempt */

const CI_STATUS = "CI Status";
const MISSING_WORKFLOWS = /without `?workflows`? permission/iu;
const ALREADY_MERGEABLE = /is in (clean|unstable) status/iu;

/** @param {string | undefined} login @param {string | undefined} appSlug */
const isApp = (login, appSlug) => String(login ?? "").replace(/\[bot\]$/u, "") === appSlug;

/** @param {Log} core @param {PullRequest} pr @param {string} message @param {string | undefined} appSlug */
function warnMergeFailure(core, pr, message, appSlug) {
  const appName = appSlug || "merge app";
  if (MISSING_WORKFLOWS.test(message)) {
    core.warning(
      `${appName} lacks workflows: write, so #${pr.number} was not queued: it changes a workflow file. Enable workflows: write on the ${appName} App and accept it on the installation. (${message})`,
    );
  } else {
    core.warning(`Could not queue #${pr.number}: ${message}`);
  }
}

/** @param {MergeAttempt} attempt */
async function applyMergeQueue({ ops, pr, appSlug, variables }) {
  const armedByApp = pr.auto_merge && isApp(pr.auto_merge.enabled_by?.login, appSlug);
  if (pr.auto_merge && !armedByApp) await ops.disarm(pr.node_id);
  try {
    await ops.enqueue(variables);
  } catch (error) {
    if (armedByApp || !ALREADY_MERGEABLE.test(errorMessage(error))) throw error;
    await ops.enqueue(variables);
  }
}

/** @param {MergeAttempt} attempt */
async function applyDirectSquash({ ops, variables }) {
  await ops.mergeSquash(variables);
}

const MERGE_STRATEGY_HANDLERS = Object.freeze({
  [MERGE_STRATEGIES.MERGE_QUEUE]: applyMergeQueue,
  [MERGE_STRATEGIES.DIRECT_SQUASH]: applyDirectSquash,
});

/** @param {Log} core @param {PullRequest} pr @param {MergeStrategy} strategyName */
function logMergeSuccess(core, pr, strategyName) {
  if (strategyName === MERGE_STRATEGIES.MERGE_QUEUE) {
    core.info(`Queued #${pr.number} at ${pr.head.sha}.`);
    return;
  }
  core.info(`Squash-merged #${pr.number} at ${pr.head.sha} (${strategyName}).`);
}

/** @param {{ prQuery: PullQuery, pr: PullRequest, inputs: GateInputs, proveReview: ProveReview }} options */
async function skipReason({ prQuery, pr, inputs, proveReview }) {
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

/** @param {Omit<MergeAttempt, "variables"> & { core: Log, strategy: MergeStrategy }} target @returns {Promise<MergeOutcome>} */
async function mergePull({ ops, core, pr, strategy, appSlug }) {
  const variables = { id: pr.node_id, head: pr.head.sha };
  try {
    await MERGE_STRATEGY_HANDLERS[strategy]({ ops, pr, appSlug, variables });
  } catch (error) {
    warnMergeFailure(core, pr, errorMessage(error), appSlug);
    return MERGE_OUTCOMES.FAILED;
  }
  logMergeSuccess(core, pr, strategy);
  return MERGE_OUTCOMES.QUEUED;
}

module.exports = {
  CI_STATUS,
  MERGE_STRATEGIES,
  createMergeOps,
  isApp,
  mergePull,
  skipReason,
};
