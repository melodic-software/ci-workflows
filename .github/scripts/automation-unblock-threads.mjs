import fs from "node:fs";
import process from "node:process";

import {
  isTrustedAutomationBotComment,
  normalizeBotBaseLogin,
} from "#automation-core/code-hosting";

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

const CRITICAL_FINDING_RE =
  /(?<![a-z0-9])(?:critical|block(?:ing|ers?)|P0)(?![a-z0-9])|[\u{1F534}\u{1F7E5}\u{1F6D1}\u{1F6A8}]/iu;
const LOWER_RATING_RE =
  /(?<![\s\S])[^\n]{0,20}!\[P[1-3] Badge\]|(?<![\s\S])\s{0,10}\*\*(?:important|suggestion)(?:\*\*|[:,]|\s\()|^[>*_`#\s]{0,10}severity\b[*_`:\s]{1,10}(?:important|suggestion)\b/imu;

const botLogin = (actor) => (actor?.__typename === "Bot" ? normalizeBotBaseLogin(actor.login) : "");

function isEditedOnlyByAuthor({ author, editor, lastEditedAt, userContentEdits }) {
  const edits = userContentEdits?.nodes ?? [];
  const editors = edits.map((edit) => edit?.editor);
  if (editor || lastEditedAt) {
    if (edits.length === 0) return false;
    editors.push(editor);
  }
  return (
    edits.length === (userContentEdits?.totalCount ?? 0) &&
    editors.every((actor) => botLogin(actor) === botLogin(author))
  );
}

const mayCloseThreadsOn = ({ author }, owners) =>
  author?.__typename === "User" && owners.has(author.databaseId);

function validateThreadComments(comments, reviewers) {
  for (const comment of comments) {
    const login = botLogin(comment.author);
    if (!reviewers.has(login) || isTrustedAutomationBotComment(comment)) {
      return "not every comment is by a configured reviewer bot";
    }
    if (!isEditedOnlyByAuthor(comment)) return "someone else may have edited it";
    if (CRITICAL_FINDING_RE.test(comment.body)) {
      return "it may be rated critical";
    }
  }
  if (!LOWER_RATING_RE.test(comments[0].body)) {
    return "it has no rating below critical";
  }
  return "";
}

function reasonToLeaveOpen(thread, { repository, prNumber, headSha, reviewers, owners }) {
  const pr = thread?.pullRequest;
  const comments = thread?.comments?.nodes ?? [];
  if (pr?.number !== prNumber || pr.repository?.nameWithOwner !== repository) {
    return "it is not on this pull request";
  }
  if (!headSha || pr.headRefOid !== headSha) {
    return "the pull request has newer commits";
  }
  if (!mayCloseThreadsOn(pr, owners)) {
    return "its pull request was not opened by a trusted owner";
  }
  if (thread.isResolved ?? true) return "it is already closed";
  if (thread.resolvedBy) return "someone closed it before";
  if (comments.length === 0 || comments.length !== thread.comments.totalCount) {
    return "not all of its comments could be read";
  }
  const commentIssue = validateThreadComments(comments, reviewers);
  if (commentIssue) return commentIssue;
  return thread.isOutdated ? "" : "GitHub does not mark it outdated";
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

export async function replyToResolvedThreads({ github, core, env = process.env }) {
  for (const item of JSON.parse(env.RESOLVED_THREADS_JSON || "[]")) {
    try {
      await github.graphql(REPLY_MUTATION, {
        threadId: item.id,
        body: item.reply,
      });
    } catch (err) {
      core.warning(`Failed to reply to thread ${item.id}: ${err.message || err}`);
    }
  }
}
