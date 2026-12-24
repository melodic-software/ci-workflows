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

async function checkQueue({ github, core, env }) {
  const owner = env.OWNER;
  const repo = env.REPO;
  const headRefName = env.BRANCH;

  let nodes;
  try {
    const { repository } = await github.graphql(
      `query($owner: String!, $repo: String!, $headRefName: String!) {
        repository(owner: $owner, name: $repo) {
          pullRequests(headRefName: $headRefName, states: [OPEN], first: 10) {
            nodes {
              number
              url
              isInMergeQueue
              headRepositoryOwner { login }
              timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
                nodes { __typename }
              }
            }
          }
        }
      }`,
      { owner, repo, headRefName },
    );
    nodes = repository?.pullRequests?.nodes ?? [];
  } catch (error) {
    core.setOutput("queued", "false");
    core.setOutput("merge-queue-state", "unknown");
    core.warning(
      `Could not read the merge-queue state of ${owner}/${repo}:${headRefName}: ${describeApiFailure("read merge-queue state", error)}.`,
    );
    return;
  }

  const isQueued = (pull) =>
    pull.isInMergeQueue ||
    pull.timelineItems?.nodes?.at(-1)?.__typename === "AddedToMergeQueueEvent";
  const queued = nodes.filter(
    (pull) => isQueued(pull) && pull.headRepositoryOwner?.login === owner,
  );
  if (queued.length === 0) {
    core.setOutput("queued", "false");
    core.setOutput("merge-queue-state", "clear");
    return;
  }

  core.setOutput("queued", "true");
  core.setOutput("merge-queue-state", "queued");
  core.setOutput("pr-number", queued.map((pull) => pull.number).join(","));
  core.setOutput("pr-url", queued.map((pull) => pull.url).join(", "));
  const prList = queued.map((pull) => `#${pull.number} (${pull.url})`).join(", ");
  const message =
    `Deferred sync for ${owner}/${repo}: ${prList} on ${headRefName} is already in the merge queue ` +
    "(state: queued), so this run changed nothing there. The next nightly run of Maintenance Sync Standards " +
    "in melodic-software/standards that starts after that pull request has left the queue repeats the sync if " +
    "it is still needed. That run syncs nothing while the newest run of a workflow on any open public sync " +
    "pull request failed or was cancelled; its error then names the pull request to fix. Fix, if the sync " +
    "cannot wait: when that pull request has left the queue, start the workflow by hand with dry-run off and " +
    `targets ${owner}/${repo}. Not a fix: editing the synced files in ${owner}/${repo}, because the next sync ` +
    "overwrites them.";
  core.info(message);
  await core.summary.addRaw(`${message}\n`).write();
}

module.exports = { checkSyncMergeQueue };
