// @ts-check
"use strict";

const { triageBotThreads } = require("#automation-core/capabilities/pull-request-merging");
const { DEPENDABOT_ID } = require("./gate.cjs");
const { httpStatus } = require("./http-status.cjs");
const { CI_STATUS } = require("./queue.cjs");

/** @import { GitHubClient, LabelNode, MergeStateStatus, PullFacts, PullFactsResponse, PullRequest, RepositoryRef, Sleep } from "./types.ts" */

const HOLD_LABELS = [
  "do-not-merge",
  "needs-human",
  "needs-session",
  "needs-owner-decision",
  "security: outside-actor",
  "wip",
];
const PERMANENT_LABELS = ["owner-decision", "needs-owner-decision"];
// https://docs.github.com/en/graphql/reference/enums#mergestatestatus
/** @type {ReadonlySet<MergeStateStatus>} */
const READY_STATES = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);
const UNAPPROVED = new Set(["CHANGES_REQUESTED", "REVIEW_REQUIRED"]);
const PASSED_CHECKS = new Set(["success", "neutral", "skipped"]);
/** @type {ReadonlySet<number | undefined>} */
const UNREADABLE = new Set([403, 404]);
const FAILED_CHECKS = new Set(["failed_checks", "checks_timed_out"]);
const UNREADABLE_CHECKS = "its checks cannot be read";
const MAX_EJECTIONS = 2;
const STATE_READS = 4;
const STATE_WAIT_MS = 5000;

const PULL_FACTS = `query($owner: String!, $repo: String!, $number: Int!, $head: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      isDraft
      isInMergeQueue
      mergeStateStatus
      reviewDecision
      headRefOid
      baseRefName
      changedFiles
      labels(first: 100) { totalCount nodes { name } }
      baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
        nodes { __typename }
      }
      labelEvents: timelineItems(first: 100, itemTypes: [LABELED_EVENT]) {
        pageInfo { hasNextPage }
        nodes { ... on LabeledEvent { label { name } } }
      }
      queueEvents: timelineItems(last: 100, itemTypes: [PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes { __typename ... on RemovedFromMergeQueueEvent { reason } }
      }
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated resolvedBy { login }
          comments(first: 10) {
            totalCount
            nodes {
              body lastEditedAt
              author { __typename login }
              editor { __typename login }
              userContentEdits(first: 20) {
                totalCount
                nodes { editor { __typename login } }
              }
            }
          }
        }
      }
    }
    pullRequests(headRefName: $head, first: 100) {
      pageInfo { hasNextPage }
      nodes {
        number
        baseRefName
        isCrossRepository
        baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
          nodes { __typename }
        }
      }
    }
  }
}`;

/**
 * Read everything that can hold a pull request, again while GitHub works out its merge state.
 * @param {{ github: GitHubClient, repo: RepositoryRef, pr: PullRequest, sleep: Sleep }} target
 */
async function readPullFacts({ github, repo, pr, sleep }) {
  /** @returns {Promise<PullFacts>} */
  const readOnce = async () => {
    /** @type {PullFactsResponse} */
    const { repository } = await github.graphql(PULL_FACTS, {
      ...repo,
      number: pr.number,
      head: pr.head.ref,
    });
    return { ...repository.pullRequest, sameBranch: repository.pullRequests };
  };
  let facts = await readOnce();
  for (let reads = 1; reads < STATE_READS && facts.mergeStateStatus === "UNKNOWN"; reads += 1) {
    await sleep(STATE_WAIT_MS);
    facts = await readOnce();
  }
  return facts;
}

/** @param {Pick<PullRequest, "user">} pull */
const isDependabot = (pull) => pull.user?.id === DEPENDABOT_ID;

/** @param {readonly LabelNode[]} nodes @param {readonly string[]} names */
const named = (nodes, names) =>
  nodes.find(({ label, name }) => names.includes(String(label?.name ?? name).toLowerCase()));

/** @param {PullFacts} facts */
function labelReason({ labels, labelEvents }) {
  const held = named(labels.nodes, HOLD_LABELS);
  if (held) return `it carries the ${held.name} label`;
  if (named(labelEvents.nodes, PERMANENT_LABELS)) {
    return "it was held for an owner decision, and removing the label does not end that";
  }
  return labels.totalCount > labels.nodes.length || labelEvents.pageInfo.hasNextPage
    ? "it has more labels or label events than the job reads"
    : "";
}

/** @param {PullFacts} facts @param {string} branch */
function historyReason({ baseChanges, sameBranch }, branch) {
  if (baseChanges.nodes.length > 0) return "its base branch was changed";
  if (sameBranch.pageInfo.hasNextPage) {
    return "its branch has more pull requests than the job reads";
  }
  const other = sameBranch.nodes.find(
    (pull) =>
      !pull.isCrossRepository && (pull.baseRefName !== branch || pull.baseChanges.nodes.length > 0),
  );
  return other ? `#${other.number} from the same branch had another base branch` : "";
}

/** @param {PullFacts} facts @param {PullRequest} pr */
function queueReason({ isInMergeQueue, queueEvents }, pr) {
  if (isInMergeQueue) return "it is already in the merge queue";
  const events = queueEvents.nodes;
  const lastPush = events.findLastIndex(
    (event) => event.__typename !== "RemovedFromMergeQueueEvent",
  );
  const ejections = events
    .slice(lastPush + 1)
    .filter((event) => isDependabot(pr) || FAILED_CHECKS.has(event.reason ?? "")).length;
  return ejections >= MAX_EJECTIONS ? `the merge queue removed this commit ${ejections} times` : "";
}

/**
 * Why this pull request waits whatever its reviews say, or an empty string.
 * @param {PullFacts} facts
 * @param {{ branch: string, pr: PullRequest }} target
 */
function holdReason(facts, { branch, pr }) {
  if (facts.state !== "OPEN") return "it is not open";
  if (facts.headRefOid !== pr.head.sha) return "it has a newer commit";
  if (facts.isDraft) return "it is a draft";
  if (facts.baseRefName !== branch) return `it does not target ${branch}`;
  return (
    labelReason(facts) ||
    historyReason(facts, branch) ||
    queueReason(facts, pr) ||
    (READY_STATES.has(facts.mergeStateStatus) ? "" : `its merge state is ${facts.mergeStateStatus}`)
  );
}

/** @param {PullFacts} facts @param {{ branch: string, pr: PullRequest }} target */
function findSettledThreads(facts, target) {
  const waitsForThreads =
    facts.mergeStateStatus === "BLOCKED" &&
    !UNAPPROVED.has(facts.reviewDecision ?? "") &&
    !holdReason({ ...facts, mergeStateStatus: "CLEAN" }, target);
  return waitsForThreads ? triageBotThreads(facts.reviewThreads.nodes) : [];
}

/** @param {{ github: GitHubClient, repo: RepositoryRef, headSha: string }} target */
async function readChecks({ github, repo, headSha }) {
  const commit = { ...repo, ref: headSha, per_page: 100 };
  const runs = await github.paginate(github.rest.checks.listForRef, commit);
  const workflowRuns = await github.paginate(github.rest.actions.listWorkflowRunsForRepo, {
    ...repo,
    head_sha: headSha,
    per_page: 100,
  });
  const { data: status } = await github.rest.repos.getCombinedStatusForRef(commit);
  const workflowOfSuite = new Map(
    workflowRuns.map((run) => [run.check_suite_id, `workflow ${run.workflow_id} ${run.event}`]),
  );
  /** @param {typeof runs[number]} run */
  const checkOf = ({ name, check_suite: { id } }) => `${workflowOfSuite.get(id) ?? id} ${name}`;
  const latest = new Map(runs.toSorted((a, b) => a.id - b.id).map((run) => [checkOf(run), run]));
  return { runs: [...latest.values()], status };
}

/** @param {Parameters<typeof readChecks>[0]} target */
async function checksReason(target) {
  try {
    const { runs, status } = await readChecks(target);
    const passed =
      runs.some(({ name }) => name === CI_STATUS) &&
      runs.every(({ conclusion }) => PASSED_CHECKS.has(conclusion ?? "")) &&
      (status.total_count === 0 || status.state === "success");
    return passed ? "" : "not every check of its commit has passed";
  } catch (error) {
    if (UNREADABLE.has(httpStatus(error))) return UNREADABLE_CHECKS;
    throw error;
  }
}

module.exports = {
  HOLD_LABELS,
  UNREADABLE_CHECKS,
  checksReason,
  findSettledThreads,
  holdReason,
  isDependabot,
  labelReason,
  readPullFacts,
};
