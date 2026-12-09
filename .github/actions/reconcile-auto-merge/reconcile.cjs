"use strict";

const fs = require("node:fs");

const FETCH_STATE_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        id state isDraft isCrossRepository headRefOid
        mergeStateStatus isInMergeQueue
        mergeQueue { id }
        headRepository { nameWithOwner }
        baseRepository { nameWithOwner }
        autoMergeRequest { enabledAt }
        labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
        reviewThreads(first: 100) { totalCount pageInfo { hasNextPage } nodes { isResolved } }
      }
    }
  }
`;

const ENABLE_AUTO_MERGE_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: SQUASH, expectedHeadOid: $expectedHeadOid }) {
      pullRequest { id autoMergeRequest { enabledAt } }
    }
  }
`;

const ENQUEUE_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }) {
      mergeQueueEntry { id }
    }
  }
`;

const MERGE_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    mergePullRequest(input: { pullRequestId: $pullRequestId, mergeMethod: SQUASH, expectedHeadOid: $expectedHeadOid }) {
      pullRequest { id merged }
    }
  }
`;

const DEQUEUE_MUTATION = `
  mutation($pullRequestId: ID!) {
    dequeuePullRequest(input: { id: $pullRequestId }) {
      mergeQueueEntry { id }
    }
  }
`;

const DISABLE_AUTO_MERGE_MUTATION = `
  mutation($pullRequestId: ID!) {
    disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
      pullRequest {
        number
      }
    }
  }
`;

function clean(value) {
  return String(value ?? "")
    .replaceAll(/[\r\n|]+/g, " ")
    .trim();
}

async function writeFailureSummary(core, heading, message) {
  await core.summary
    .addHeading(heading, 4)
    .addTable([
      [
        { data: "Status", header: true },
        { data: "Error", header: true },
      ],
      ["`failed`", clean(message)],
    ])
    .write();
}

async function fetchState({ github, context, env = process.env }) {
  const gql = await github.graphql(FETCH_STATE_QUERY, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    number: Number(env.PR_NUMBER),
  });
  const pullRequest = gql?.repository?.pullRequest || null;
  fs.writeFileSync(
    env.PAYLOAD_FILE,
    JSON.stringify({
      mergeEnabled: env.MERGE_ENABLED === "true",
      pipelineOutcome: env.PIPELINE_OUTCOME || "",
      verifyHold: env.VERIFY_HOLD === "true",
      headSha: env.HEAD_SHA || "",
      pullRequest,
    }),
    "utf8",
  );
}

async function arm({ github, core, env = process.env }) {
  let status = "armed";
  let detail = "";
  try {
    const res = await github.graphql(
      ENABLE_AUTO_MERGE_MUTATION,
      JSON.parse(env.MUTATION_INPUT),
    );
    detail =
      res?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest
        ?.enabledAt || "pending";
  } catch (error) {
    if (!/is in (clean|unstable) status/iu.test(error.message)) {
      await writeFailureSummary(
        core,
        `Auto-Merge Failed: PR #${env.PR_NUMBER}`,
        error.message,
      );
      throw error;
    }
    status = "skipped";
    detail = clean(error.message);
    core.info(`Auto-merge skipped on #${env.PR_NUMBER}: ${detail}`);
  }
  core.setOutput("auto-merge-status", status);
  await core.summary
    .addHeading(`Auto-Merge: PR #${env.PR_NUMBER}`, 4)
    .addTable([
      [
        { data: "Field", header: true },
        { data: "Value", header: true },
      ],
      ["Status", `\`${status}\``],
      ["Merge method", "`SQUASH`"],
      ["Head SHA", `\`${env.HEAD_SHA}\``],
      ["Detail", detail],
    ])
    .write();
}

async function enqueue({ github, core, env = process.env }) {
  let detail = "";
  try {
    const res = await github.graphql(
      ENQUEUE_MUTATION,
      JSON.parse(env.MUTATION_INPUT),
    );
    detail = res?.enqueuePullRequest?.mergeQueueEntry?.id || "enqueued";
  } catch (error) {
    await writeFailureSummary(
      core,
      `Merge Queue Enqueue Failed: PR #${env.PR_NUMBER}`,
      error.message,
    );
    throw error;
  }
  core.setOutput("auto-merge-status", "enqueued");
  await core.summary
    .addHeading(`Merge Queue Enqueued: PR #${env.PR_NUMBER}`, 4)
    .addTable([
      [
        { data: "Field", header: true },
        { data: "Value", header: true },
      ],
      ["Status", "`enqueued`"],
      ["Head SHA", `\`${env.HEAD_SHA}\``],
      ["Entry", detail],
    ])
    .write();
}

async function merge({ github, core, env = process.env }) {
  try {
    await github.graphql(MERGE_MUTATION, JSON.parse(env.MUTATION_INPUT));
  } catch (error) {
    await writeFailureSummary(
      core,
      `Squash-Merge Failed: PR #${env.PR_NUMBER}`,
      error.message,
    );
    throw error;
  }
  core.setOutput("auto-merge-status", "merged");
  await core.summary
    .addHeading(`Squash-Merged: PR #${env.PR_NUMBER}`, 4)
    .addTable([
      [
        { data: "Field", header: true },
        { data: "Value", header: true },
      ],
      ["Status", "`merged`"],
      ["Merge method", "`SQUASH`"],
      ["Head SHA", `\`${env.HEAD_SHA}\``],
    ])
    .write();
}

async function dequeue({ github, core, env = process.env }) {
  try {
    await github.graphql(DEQUEUE_MUTATION, JSON.parse(env.MUTATION_INPUT));
  } catch (error) {
    await writeFailureSummary(
      core,
      `Merge Queue Dequeue Failed: PR #${env.PR_NUMBER}`,
      error.message,
    );
    throw error;
  }
  core.setOutput("auto-merge-status", "dequeued");
  await core.summary
    .addHeading(`Merge Queue Dequeued: PR #${env.PR_NUMBER}`, 4)
    .addTable([
      [
        { data: "Field", header: true },
        { data: "Value", header: true },
      ],
      ["Status", "`dequeued`"],
      ["Head SHA", `\`${env.HEAD_SHA}\``],
      ["Reason", clean(env.AUTO_MERGE_REASON)],
    ])
    .write();
}

async function disarm({ github, core, env = process.env }) {
  try {
    await github.graphql(
      DISABLE_AUTO_MERGE_MUTATION,
      JSON.parse(env.MUTATION_INPUT),
    );
  } catch (error) {
    await writeFailureSummary(
      core,
      `Auto-Merge Disarm Failed: PR #${env.PR_NUMBER}`,
      error.message,
    );
    throw error;
  }
  core.setOutput("auto-merge-status", "disarmed");
  await core.summary
    .addHeading(`Auto-Merge Disarmed: PR #${env.PR_NUMBER}`, 4)
    .addTable([
      [
        { data: "Field", header: true },
        { data: "Value", header: true },
      ],
      ["Status", "`disarmed`"],
      ["Head SHA", `\`${env.HEAD_SHA}\``],
      ["Reason", clean(env.AUTO_MERGE_REASON)],
    ])
    .write();
}

module.exports = {
  arm,
  clean,
  dequeue,
  disarm,
  enqueue,
  fetchState,
  merge,
};
