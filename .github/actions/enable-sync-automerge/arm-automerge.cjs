"use strict";

const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function statusRollupState(pull) {
  return pull?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
}

async function tryDirectSquashMerge({
  github,
  core,
  owner,
  repo,
  pullNumber,
  expectedHeadOid,
}) {
  try {
    await github.rest.pulls.merge({
      owner,
      repo,
      pull_number: pullNumber,
      merge_method: "squash",
      sha: expectedHeadOid,
    });
    core.info(
      `Directly merged ${owner}/${repo}#${pullNumber} at ${expectedHeadOid} via ruleset bypass.`,
    );
    return true;
  } catch (error) {
    core.info(
      `Direct squash merge skipped for ${owner}/${repo}#${pullNumber}: ${describeApiFailure("direct squash merge", error)}.`,
    );
    return false;
  }
}

async function waitAndDirectMergeIfBlocked({
  readPull,
  initialPull,
  github,
  core,
  owner,
  repo,
  pullNumber,
  expectedHeadOid,
  waitSeconds,
  pollSeconds,
  sleep,
}) {
  const safePollMs = Math.max(0, pollSeconds) * 1000;
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  let current = initialPull;

  for (;;) {
    if (!current) return false;
    if (current.state === "MERGED") return true;
    if (current.state && current.state !== "OPEN") return false;
    if (current.headRefOid !== expectedHeadOid) return false;

    const rollup = statusRollupState(current);
    if (rollup === "FAILURE" || rollup === "ERROR") {
      core.info(
        `Checks on ${owner}/${repo}#${pullNumber} concluded ${rollup}; leaving auto-merge armed without direct merge.`,
      );
      return false;
    }
    if (
      rollup === "SUCCESS" &&
      (current.mergeStateStatus === "BLOCKED" ||
        current.mergeStateStatus === "CLEAN")
    ) {
      return tryDirectSquashMerge({
        github,
        core,
        owner,
        repo,
        pullNumber,
        expectedHeadOid,
      });
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      core.info(
        `Timed out waiting for checks on ${owner}/${repo}#${pullNumber}; auto-merge stays armed.`,
      );
      return false;
    }
    await sleep(Math.min(safePollMs, remainingMs));
    current = await readPull();
  }
}

async function enableSyncAutomerge({
  github,
  core,
  env = process.env,
  sleep = defaultSleep,
}) {
  core.setOutput("merged", "false");
  try {
    await armAutomerge({ github, core, env, sleep });
  } catch (error) {
    core.setOutput("armed", "false");
    core.setOutput("merged", "false");
    core.setFailed(
      `Could not arm auto-merge on ${env.OWNER}/${env.REPO}#${env.PR_NUMBER}: ${describeApiFailure("read pull request", error)}.`,
    );
  }
}

async function armAutomerge({ github, core, env, sleep }) {
  const owner = env.OWNER;
  const repo = env.REPO;
  const pullNumber = Number(env.PR_NUMBER);
  const headChanged = ["created", "updated"].includes(env.OPERATION);
  const pushedHeadOid = env.HEAD_SHA;
  const retrySeconds = Number(env.HEAD_RETRY_SECONDS);
  const directMergeWhenBlocked = env.DIRECT_MERGE_WHEN_BLOCKED === "true";
  const directMergeWaitSeconds = Number(env.DIRECT_MERGE_WAIT_SECONDS ?? 0);
  const directMergePollSeconds = Number(env.DIRECT_MERGE_POLL_SECONDS ?? 20);
  const headMismatch =
    /expected head oid does not match the current head oid/iu;

  const readPull = async () => {
    const { repository } = await github.graphql(
      `query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            id
            state
            mergeStateStatus
            headRefOid
            autoMergeRequest { enabledAt }
            commits(last: 1) {
              nodes {
                commit {
                  statusCheckRollup { state }
                }
              }
            }
            timelineItems(first: 1, itemTypes: [AUTO_MERGE_ENABLED_EVENT, AUTO_SQUASH_ENABLED_EVENT, AUTO_REBASE_ENABLED_EVENT]) {
              nodes { __typename }
            }
          }
        }
      }`,
      { owner, repo, number: pullNumber },
    );
    return repository?.pullRequest;
  };
  const pull = await readPull();
  if (!pull) {
    core.setOutput("armed", "false");
    core.warning(
      `Could not read ${owner}/${repo}#${pullNumber} to arm auto-merge.`,
    );
    return;
  }
  const everArmed =
    pull.autoMergeRequest || pull.timelineItems.nodes.length > 0;
  if (everArmed && !headChanged) {
    core.setOutput("armed", pull.autoMergeRequest ? "true" : "false");
    if (directMergeWhenBlocked && pull.autoMergeRequest && pull.headRefOid) {
      const merged = await waitAndDirectMergeIfBlocked({
        readPull,
        initialPull: pull,
        github,
        core,
        owner,
        repo,
        pullNumber,
        expectedHeadOid: pull.headRefOid,
        waitSeconds: directMergeWaitSeconds,
        pollSeconds: directMergePollSeconds,
        sleep,
      });
      if (merged) {
        core.setOutput("merged", "true");
        return;
      }
    }
    core.info(
      `Auto-merge was already armed on ${owner}/${repo}#${pullNumber} and its head is unchanged; leaving its current state alone.`,
    );
    return;
  }
  if (!pull.headRefOid) {
    core.setOutput("armed", "false");
    core.warning(
      `No head oid for ${owner}/${repo}#${pullNumber}; not arming auto-merge without a head check.`,
    );
    return;
  }

  const arm = (expectedHeadOid) => {
    if (pushedHeadOid && expectedHeadOid !== pushedHeadOid) {
      core.info(
        `${owner}/${repo}#${pullNumber} reports head ${expectedHeadOid}, not the ${pushedHeadOid} this run pushed; arming at the reported head.`,
      );
    }
    return github.graphql(
      `mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
        enablePullRequestAutoMerge(input: {
          pullRequestId: $pullRequestId
          mergeMethod: SQUASH
          expectedHeadOid: $expectedHeadOid
        }) {
          pullRequest { autoMergeRequest { enabledAt } }
        }
      }`,
      { pullRequestId: pull.id, expectedHeadOid },
    );
  };

  let disarmed = false;
  let armedHeadOid = pull.headRefOid;
  try {
    if (pull.autoMergeRequest) {
      await github.graphql(
        `mutation($pullRequestId: ID!) {
          disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
            pullRequest { id }
          }
        }`,
        { pullRequestId: pull.id },
      );
      disarmed = true;
    }
    try {
      await arm(armedHeadOid);
    } catch (error) {
      if (!headMismatch.test(error.message)) throw error;
      core.info(
        `Head of ${owner}/${repo}#${pullNumber} moved before the arm; re-reading it once.`,
      );
      await sleep(retrySeconds * 1000);
      armedHeadOid = (await readPull())?.headRefOid;
      if (!armedHeadOid) throw error;
      await arm(armedHeadOid);
    }
    core.info(
      `Armed auto-merge on ${owner}/${repo}#${pullNumber} at ${armedHeadOid}.`,
    );
    core.setOutput("armed", "true");
  } catch (error) {
    core.setOutput("armed", "false");
    if (disarmed) {
      core.setFailed(
        `Disarmed auto-merge on ${owner}/${repo}#${pullNumber} but could not re-arm it: ${describeApiFailure("arm auto-merge", error)}.`,
      );
      return;
    }
    core.warning(
      `Could not arm auto-merge on ${owner}/${repo}#${pullNumber}: ${describeApiFailure("arm auto-merge", error)}.`,
    );
    return;
  }

  if (directMergeWhenBlocked) {
    try {
      const latestPull = await readPull();
      const merged = await waitAndDirectMergeIfBlocked({
        readPull,
        initialPull: latestPull,
        github,
        core,
        owner,
        repo,
        pullNumber,
        expectedHeadOid: armedHeadOid,
        waitSeconds: directMergeWaitSeconds,
        pollSeconds: directMergePollSeconds,
        sleep,
      });
      if (merged) core.setOutput("merged", "true");
    } catch (error) {
      core.info(
        `Direct squash merge check skipped for ${owner}/${repo}#${pullNumber}: ${describeApiFailure("read pull request", error)}.`,
      );
    }
  }
}

module.exports = { enableSyncAutomerge };
