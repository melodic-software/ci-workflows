import fs from "node:fs";
import process from "node:process";

import {
  RATINGS_BELOW_CRITICAL,
  reasonToLeaveThreadOpen,
} from "#automation-core/capabilities/pull-request-merging";

import {
  loadTrustedList,
  trustedListPath,
} from "../actions/check-trusted-trigger/trusted-actors.mjs";

const REPLY_MUTATION = `mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}`;

const THREAD_QUERY = `query($threadId: ID!) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      isResolved isOutdated resolvedBy { login }
      pullRequest {
        number headRefOid
        author { __typename ... on User { databaseId } }
        repository { nameWithOwner }
      }
      comments(first: 100) {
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
}`;

const RESOLVE_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

const mayCloseThreadsOn = ({ author }, owners) =>
  author?.__typename === "User" && owners.has(author.databaseId);

function reasonToLeaveOpen(thread, { repository, prNumber, headSha, reviewers, owners }) {
  const pr = thread?.pullRequest;
  if (pr?.number !== prNumber || pr.repository?.nameWithOwner !== repository) {
    return "it is not on this pull request";
  }
  if (!headSha || pr.headRefOid !== headSha) {
    return "the pull request has newer commits";
  }
  if (!mayCloseThreadsOn(pr, owners)) {
    return "its pull request was not opened by a trusted owner";
  }
  return reasonToLeaveThreadOpen(thread, (login) => reviewers.has(login), RATINGS_BELOW_CRITICAL);
}

export async function resolveAllowlistedThreads({ github, context, core, env = process.env }) {
  const accepted = JSON.parse(env.VALIDATED_THREADS_JSON || "[]");
  const rejectedCount = Number.parseInt(env.REJECTED_THREAD_COUNT || "0", 10) || 0;
  if (rejectedCount > 0) {
    core.info(
      `Rejected ${rejectedCount} untrusted, human, or invalid review thread resolution request(s).`,
    );
  }
  const { configuredReviewerBots } = JSON.parse(fs.readFileSync(env.UNBLOCK_CONTEXT_FILE, "utf8"));
  const expected = {
    repository: `${context.repo.owner}/${context.repo.repo}`,
    prNumber: Number(env.PR_NUMBER),
    headSha: env.EXPECTED_HEAD_SHA,
    reviewers: new Set(configuredReviewerBots),
    owners: loadTrustedList(trustedListPath(env)).humans,
  };
  const resolved = [];
  let failedCount = 0;
  for (const item of accepted) {
    try {
      const { node } = await github.graphql(THREAD_QUERY, { threadId: item.id });
      const reason = reasonToLeaveOpen(node, expected);
      if (reason) {
        core.info(`Left review thread ${item.id} open: ${reason}`);
        continue;
      }
      const res = await github.graphql(RESOLVE_MUTATION, { threadId: item.id });
      if (res?.resolveReviewThread?.thread?.isResolved) {
        resolved.push(item);
        core.info(`Closed review thread ${item.id}`);
      } else {
        failedCount += 1;
        core.warning(`GitHub left review thread ${item.id} unresolved`);
      }
    } catch (err) {
      failedCount += 1;
      core.warning(`Failed to resolve thread ${item.id}: ${err.message || err}`);
    }
  }
  core.setOutput("resolved-thread-count", String(resolved.length));
  core.setOutput("failed-thread-count", String(failedCount));
  core.setOutput("resolved-threads-json", JSON.stringify(resolved));
}

export async function replyToThreads({ github, core, replies }) {
  for (const item of replies) {
    try {
      await github.graphql(REPLY_MUTATION, { threadId: item.id, body: item.reply });
    } catch (err) {
      core.warning(`Failed to reply to thread ${item.id}: ${err.message || err}`);
    }
  }
}

export async function replyToResolvedThreads({ github, core, env = process.env }) {
  await replyToThreads({ github, core, replies: JSON.parse(env.RESOLVED_THREADS_JSON || "[]") });
}
