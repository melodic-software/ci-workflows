"use strict";

const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);

const TRANSIENT_HTTP_STATUSES = new Set([500, 502, 503, 504]);
const MAX_TRANSIENT_ATTEMPTS = 3;
const DEFAULT_TRANSIENT_BACKOFF_MS = 2000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isTransientGraphqlError(error) {
  const raw = error?.status ?? error?.response?.status ?? error?.statusCode;
  const status = Number(raw);
  return Number.isInteger(status) && TRANSIENT_HTTP_STATUSES.has(status);
}

async function withTransientRetry({ core, sleep, backoffMs }, operation) {
  for (let attempt = 1; attempt <= MAX_TRANSIENT_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt >= MAX_TRANSIENT_ATTEMPTS ||
        !isTransientGraphqlError(error)
      ) {
        throw error;
      }
      core.info(
        `Transient GraphQL error on attempt ${attempt} of ${MAX_TRANSIENT_ATTEMPTS} (${describeApiFailure("call GitHub GraphQL API", error)}); retrying.`,
      );
      await sleep(backoffMs * 2 ** (attempt - 1));
    }
  }
}

async function enableSyncAutomerge({
  github,
  core,
  env = process.env,
  sleep = defaultSleep,
}) {
  try {
    await armAutomerge({ github, core, env, sleep });
  } catch (error) {
    core.setOutput("armed", "false");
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
  const parsedBackoff = Number(env.GRAPHQL_RETRY_MS);
  const backoffMs =
    env.GRAPHQL_RETRY_MS !== undefined &&
    env.GRAPHQL_RETRY_MS !== "" &&
    Number.isFinite(parsedBackoff) &&
    parsedBackoff >= 0
      ? parsedBackoff
      : DEFAULT_TRANSIENT_BACKOFF_MS;
  const headMismatch =
    /expected head oid does not match the current head oid/iu;
  const retryTransient = (operation) =>
    withTransientRetry({ core, sleep, backoffMs }, operation);

  const readPull = async () => {
    const { repository } = await retryTransient(() =>
      github.graphql(
        `query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            id
            headRefOid
            autoMergeRequest { enabledAt }
            timelineItems(first: 1, itemTypes: [AUTO_MERGE_ENABLED_EVENT, AUTO_SQUASH_ENABLED_EVENT, AUTO_REBASE_ENABLED_EVENT]) {
              nodes { __typename }
            }
          }
        }
      }`,
        { owner, repo, number: pullNumber },
      ),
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
  if (pushedHeadOid && pull.headRefOid !== pushedHeadOid) {
    core.setOutput("armed", "false");
    core.setFailed(
      `${owner}/${repo}#${pullNumber} reports head ${pull.headRefOid}, not the ${pushedHeadOid} this run pushed; refusing to arm auto-merge on a foreign commit.`,
    );
    return;
  }

  const arm = (expectedHeadOid) => {
    if (pushedHeadOid && expectedHeadOid !== pushedHeadOid) {
      const mismatch = new Error(
        `${owner}/${repo}#${pullNumber} reports head ${expectedHeadOid}, not the ${pushedHeadOid} this run pushed; refusing to arm auto-merge on a foreign commit.`,
      );
      mismatch.foreignHead = true;
      throw mismatch;
    }
    return retryTransient(() =>
      github.graphql(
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
      ),
    );
  };

  let disarmed = false;
  try {
    if (pull.autoMergeRequest) {
      await retryTransient(() =>
        github.graphql(
          `mutation($pullRequestId: ID!) {
          disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
            pullRequest { id }
          }
        }`,
          { pullRequestId: pull.id },
        ),
      );
      disarmed = true;
    }
    let armedHeadOid = pull.headRefOid;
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
    if (error?.foreignHead) {
      core.setFailed(error.message);
      return;
    }
    if (disarmed) {
      core.setFailed(
        `Disarmed auto-merge on ${owner}/${repo}#${pullNumber} but could not re-arm it: ${describeApiFailure("arm auto-merge", error)}.`,
      );
      return;
    }
    core.warning(
      `Could not arm auto-merge on ${owner}/${repo}#${pullNumber}: ${describeApiFailure("arm auto-merge", error)}.`,
    );
  }
}

module.exports = { enableSyncAutomerge };
