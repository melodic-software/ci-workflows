"use strict";

const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);

const { octokitGet, readCommitReview } = require("../_review-verdict/review-result.mjs");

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
      if (attempt >= MAX_TRANSIENT_ATTEMPTS || !isTransientGraphqlError(error)) {
        throw error;
      }
      core.info(
        `Transient GraphQL error on attempt ${attempt} of ${MAX_TRANSIENT_ATTEMPTS} (${describeApiFailure("call GitHub GraphQL API", error)}); retrying.`,
      );
      await sleep(backoffMs * 2 ** (attempt - 1));
    }
  }
}

async function enableSyncAutomerge({ github, core, env = process.env, sleep = defaultSleep }) {
  try {
    await armAutomerge({ github, core, env, sleep });
  } catch (error) {
    core.setOutput("armed", "false");
    core.setFailed(
      `Could not arm auto-merge on ${env.OWNER}/${env.REPO}#${env.PR_NUMBER}: ${describeApiFailure("read pull request", error)}.`,
    );
  }
}

const HEAD_MISMATCH = /expected head oid does not match the current head oid/iu;

const READ_PULL = `query($owner: String!, $repo: String!, $number: Int!) {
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
}`;

const DISARM = `mutation($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
    pullRequest { id }
  }
}`;

const ARM = `mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: {
    pullRequestId: $pullRequestId
    mergeMethod: SQUASH
    expectedHeadOid: $expectedHeadOid
  }) {
    pullRequest { autoMergeRequest { enabledAt } }
  }
}`;

class ForeignHead extends Error {}

function readBackoffMs(raw) {
  const backoffMs = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(backoffMs) && backoffMs >= 0 ? backoffMs : DEFAULT_TRANSIENT_BACKOFF_MS;
}

function createPullRequestApi({ github, core, env, sleep }) {
  const { OWNER: owner, REPO: repo } = env;
  const retry = { core, sleep, backoffMs: readBackoffMs(env.GRAPHQL_RETRY_MS) };
  const call = (query, variables) =>
    withTransientRetry(retry, () => github.graphql(query, variables));
  return {
    read: async () => {
      const { repository } = await call(READ_PULL, { owner, repo, number: Number(env.PR_NUMBER) });
      return repository?.pullRequest;
    },
    readReview: (sha) =>
      withTransientRetry(retry, () =>
        readCommitReview({ get: octokitGet(github), repository: `${owner}/${repo}`, sha }),
      ),
    disarm: (pullRequestId) => call(DISARM, { pullRequestId }),
    arm: (pullRequestId, expectedHeadOid) => call(ARM, { pullRequestId, expectedHeadOid }),
  };
}

function findUnreviewed({ isReadable, result }, { name, headChanged }) {
  if (result?.outcome === "waiting") {
    return `The AI review of ${name} is down; not arming auto-merge for an unreviewed commit.`;
  }
  return isReadable || headChanged
    ? undefined
    : `The review result of ${name} cannot be read; not arming auto-merge for a commit that may be unreviewed.`;
}

async function findReasonToLeave(api, pull, { name, headChanged }) {
  if (!pull) return { warning: `Could not read ${name} to arm auto-merge.` };
  const everArmed = pull.autoMergeRequest || pull.timelineItems.nodes.length > 0;
  if (everArmed && !headChanged) {
    return {
      armed: Boolean(pull.autoMergeRequest),
      info: `Auto-merge was already armed on ${name} and its head is unchanged; leaving its current state alone.`,
    };
  }
  if (!pull.headRefOid) {
    return { warning: `No head oid for ${name}; not arming auto-merge without a head check.` };
  }
  const info = findUnreviewed(await api.readReview(pull.headRefOid), { name, headChanged });
  return info && { armed: Boolean(pull.autoMergeRequest), info };
}

async function armAtCurrentHead(api, pull, { requireOwnHead, waitForHead }) {
  try {
    await api.arm(pull.id, pull.headRefOid);
    return pull.headRefOid;
  } catch (error) {
    if (!HEAD_MISMATCH.test(error.message)) throw error;
    await waitForHead();
    const headOid = (await api.read())?.headRefOid;
    if (!headOid) throw error;
    requireOwnHead(headOid);
    await api.arm(pull.id, headOid);
    return headOid;
  }
}

async function armAutomerge({ github, core, env, sleep }) {
  const name = `${env.OWNER}/${env.REPO}#${Number(env.PR_NUMBER)}`;
  const api = createPullRequestApi({ github, core, env, sleep });
  const pull = await api.read();
  const headChanged = ["created", "updated"].includes(env.OPERATION);
  const leave = await findReasonToLeave(api, pull, { name, headChanged });
  if (leave) {
    core.setOutput("armed", String(leave.armed ?? false));
    if (leave.info) core.info(leave.info);
    if (leave.warning) core.warning(leave.warning);
    return;
  }

  const requireOwnHead = (headOid) => {
    if (!env.HEAD_SHA || headOid === env.HEAD_SHA) return;
    throw new ForeignHead(
      `${name} reports head ${headOid}, not the ${env.HEAD_SHA} this run pushed; refusing to arm auto-merge on a foreign commit.`,
    );
  };
  const waitForHead = async () => {
    core.info(`Head of ${name} moved before the arm; re-reading it once.`);
    await sleep(Number(env.HEAD_RETRY_SECONDS) * 1000);
  };
  let disarmed = false;
  try {
    requireOwnHead(pull.headRefOid);
    if (pull.autoMergeRequest) {
      await api.disarm(pull.id);
      disarmed = true;
    }
    const armedHeadOid = await armAtCurrentHead(api, pull, { requireOwnHead, waitForHead });
    core.info(`Armed auto-merge on ${name} at ${armedHeadOid}.`);
    core.setOutput("armed", "true");
  } catch (error) {
    core.setOutput("armed", "false");
    if (error instanceof ForeignHead) {
      core.setFailed(error.message);
      return;
    }
    const failure = describeApiFailure("arm auto-merge", error);
    if (disarmed) {
      core.setFailed(`Disarmed auto-merge on ${name} but could not re-arm it: ${failure}.`);
      return;
    }
    core.warning(`Could not arm auto-merge on ${name}: ${failure}.`);
  }
}

module.exports = { enableSyncAutomerge };
