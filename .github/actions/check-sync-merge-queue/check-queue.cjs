"use strict";

const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);

async function checkSyncMergeQueue({ github, core, env = process.env }) {
  try {
    await checkQueue({ github, core, env });
  } catch (error) {
    core.setFailed(
      `Checking the merge queue stopped: ${describeApiFailure("a GitHub API call", error)}.`,
    );
  }
}

async function readSyncPulls({ github, core, owner, repo, branch, states }) {
  try {
    const { repository } = await github.graphql(
      `query($owner: String!, $repo: String!, $headRefName: String!, $states: [PullRequestState!]!) {
        repository(owner: $owner, name: $repo) {
          pullRequests(headRefName: $headRefName, states: $states, first: 10, orderBy: { field: CREATED_AT, direction: DESC }) {
            pageInfo { hasNextPage }
            nodes {
              number
              url
              state
              mergedAt
              headRefOid
              isInMergeQueue
              headRepositoryOwner { login }
              timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
                nodes { __typename }
              }
            }
          }
        }
      }`,
      { owner, repo, headRefName: branch, states },
    );
    const pulls = repository?.pullRequests?.nodes ?? [];
    const ownPulls = pulls.filter((pull) => pull.headRepositoryOwner?.login === owner);
    if (ownPulls.length === 0 && repository?.pullRequests?.pageInfo?.hasNextPage) {
      core.warning(
        `The merge-queue state of ${owner}/${repo}:${branch} is unknown: the ${pulls.length} newest pull requests ` +
          "from a branch of that name come from forks and may hide the sync pull request. Fix: close those that " +
          "are open, then start the sync again. Not a fix: renaming the sync branch.",
      );
      return null;
    }
    return ownPulls;
  } catch (error) {
    core.warning(
      `Could not read the merge-queue state of ${owner}/${repo}:${branch}: ${describeApiFailure("read merge-queue state", error)}.`,
    );
    return null;
  }
}

function isQueued(pull) {
  return (
    pull.isInMergeQueue ||
    pull.timelineItems?.nodes?.at(-1)?.__typename === "AddedToMergeQueueEvent"
  );
}

const DEFERRAL_CAUSES = {
  queued: "is already in the merge queue",
  merged: "was merged before this run could update the branch",
};

const SYNC_WORKFLOW = "Maintenance Sync Standards";

function describeSyncRepeat(target) {
  return (
    `The next nightly run of ${SYNC_WORKFLOW} ` +
    "in melodic-software/standards that starts after that pull request has left the queue repeats the sync if " +
    `it is still needed; a push there that starts a sync of ${target} repeats it sooner. The nightly run syncs ` +
    "nothing while the newest run of a workflow on any open public sync pull request failed or was cancelled; " +
    "its error then names the pull request to fix. Fix, if the sync cannot wait: when that pull request has " +
    `left the queue, start the workflow by hand with dry-run off and targets ${target}. Not a fix: editing the ` +
    `synced files in ${target}, because the next sync overwrites them.`
  );
}

function describeWorkflowRepeat(workflow) {
  return (
    `The next run of ${workflow} that starts after that pull request has left the queue repeats the change if ` +
    `it is still needed. Fix, if it cannot wait: when that pull request has left the queue, start ${workflow} ` +
    "by hand. Not a fix: pushing to the branch while it is queued, because GitHub refuses that."
  );
}

async function reportDeferral({
  core,
  owner,
  repo,
  branch,
  pulls,
  state,
  workflow = SYNC_WORKFLOW,
}) {
  const target = `${owner}/${repo}`;
  const repeat =
    workflow === SYNC_WORKFLOW ? describeSyncRepeat(target) : describeWorkflowRepeat(workflow);
  const prList = pulls.map((pull) => `#${pull.number} (${pull.url})`).join(", ");
  const message =
    `Deferred sync for ${target}: ${prList} on ${branch} ${DEFERRAL_CAUSES[state]} ` +
    `(state: ${state}), so this run changed nothing there. ${repeat}`;
  core.info(message);
  await core.summary.addRaw(`${message}\n`).write();
}

async function checkQueue({ github, core, env }) {
  const owner = env.OWNER;
  const repo = env.REPO;
  const branch = env.BRANCH;
  const pulls = await readSyncPulls({ github, core, owner, repo, branch, states: ["OPEN"] });
  const queued = (pulls ?? []).filter(isQueued);
  if (queued.length === 0) {
    core.setOutput("queued", "false");
    core.setOutput("merge-queue-state", pulls === null ? "unknown" : "clear");
    return;
  }

  core.setOutput("queued", "true");
  core.setOutput("merge-queue-state", "queued");
  core.setOutput("pr-number", queued.map((pull) => pull.number).join(","));
  core.setOutput("pr-url", queued.map((pull) => pull.url).join(", "));
  await reportDeferral({ core, owner, repo, branch, pulls: queued, state: "queued" });
}

module.exports = { checkSyncMergeQueue, isQueued, readSyncPulls, reportDeferral };
