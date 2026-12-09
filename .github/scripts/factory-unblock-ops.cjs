"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REPLY_MUTATION = `mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}`;

const RESOLVE_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

const STICKY_MARKER = "<!-- factory-pr-pipeline-unblock -->";
const TRUSTED_BOTS = new Set(["github-actions", "melodic-automation-lanes"]);

function sanitizeFallback(value, maxLen) {
  return String(value || "")
    .replace(/[\r\n]+/gu, " ")
    .replace(/`/gu, "'")
    .replace(/@/gu, "@\u200B")
    .replace(/<!--|-->/gu, "")
    .trim()
    .slice(0, maxLen);
}

async function resolveAllowlistedThreads({ github, core, env = process.env }) {
  const accepted = JSON.parse(env.VALIDATED_THREADS_JSON || "[]");
  const rejectedCount =
    Number.parseInt(env.REJECTED_THREAD_COUNT || "0", 10) || 0;
  if (rejectedCount > 0) {
    core.info(
      `Rejected ${rejectedCount} untrusted, human, or invalid review thread resolution request(s).`,
    );
  }
  let resolvedCount = 0;
  for (const item of accepted) {
    try {
      await github.graphql(REPLY_MUTATION, {
        threadId: item.id,
        body: item.reply,
      });
      await github.graphql(RESOLVE_MUTATION, { threadId: item.id });
      resolvedCount += 1;
    } catch (err) {
      core.info(`Failed to resolve thread ${item.id}: ${err.message || err}`);
    }
  }
  core.setOutput("resolved-thread-count", String(resolvedCount));
}

async function stageUnblockPublish({
  github,
  context,
  core,
  env = process.env,
}) {
  const prNumber = Number.parseInt(env.PR_NUMBER || "", 10);
  const resolvedThreadCount =
    Number.parseInt(env.RESOLVED_THREAD_COUNT || "0", 10) || 0;
  const hasPatch = Boolean(env.PATCH_NAME);
  const pushFailed =
    env.MINT_OUTCOME === "failure" ||
    env.PUSH_OUTCOME === "failure" ||
    (hasPatch && env.PUSHED !== "true");
  let status = env.EVAL_STATUS || "skipped";
  let summary = env.REASON || "Skipped unblock run";
  let verificationCommand = "";
  let escalationReason = "";

  if (env.ARTIFACT_NAME) {
    const filePath = path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME);
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
      summary = String(data.summary || summary);
      verificationCommand = String(data.verification_command || "");
      escalationReason = String(data.escalation_reason || "");
      if (env.PUSH_REJECTED_REASON) {
        status = "needs-human";
        escalationReason = env.PUSH_REJECTED_REASON;
      } else if (data.status === "needs-human") {
        status = "needs-human";
      } else if (pushFailed) {
        status = "push-failed";
      } else if (env.PUSHED === "true" || resolvedThreadCount > 0) {
        status = "unblocked";
      } else {
        status = "no-changes";
      }
    }
  } else if (env.ELIGIBLE === "true") {
    status =
      env.PUSHED === "true"
        ? "unblocked"
        : pushFailed
          ? "push-failed"
          : "no-changes";
  }

  if (status === "push-failed") {
    const pushNote =
      env.MINT_OUTCOME === "failure"
        ? "OIDC push token mint failed"
        : "exported patch was not pushed";
    summary = `${summary} (${pushNote}; round marker omitted for retry)`;
  }

  const isRoundPost = env.ELIGIBLE === "true" && Boolean(env.MARKER);
  const roundMarker = isRoundPost && !pushFailed ? env.MARKER : "";
  const isEscalatePost = !isRoundPost && env.SHOULD_ESCALATE === "true";
  const shouldPost =
    Number.isInteger(prNumber) &&
    prNumber > 0 &&
    (isRoundPost || isEscalatePost);
  const needsHumanLabel =
    (isRoundPost && status === "needs-human") || isEscalatePost;

  let existingId = "";
  let previousBody = "";
  if (shouldPost) {
    const comments = await github.paginate(github.rest.issues.listComments, {
      ...context.repo,
      issue_number: prNumber,
      per_page: 100,
    });
    const existing = comments.find((c) => {
      const baseLogin = String(c.user?.login || "")
        .replace(/\[bot\]$/iu, "")
        .toLowerCase();
      return (
        c.user?.type === "Bot" &&
        TRUSTED_BOTS.has(baseLogin) &&
        typeof c.body === "string" &&
        c.body.includes(STICKY_MARKER)
      );
    });
    if (existing) {
      existingId = String(existing.id);
      previousBody = existing.body || "";
    }
    fs.writeFileSync(
      env.COMMENT_PAYLOAD,
      JSON.stringify({
        status,
        round: env.ROUND || "0",
        maxRounds: env.MAX_ROUNDS || "3",
        summary,
        verificationCommand,
        pushed: env.PUSHED === "true",
        newHeadSha: env.NEW_HEAD_SHA || "",
        pushOutcome: env.PUSH_OUTCOME || "",
        resolvedThreadCount,
        escalationReason,
        escalated: isEscalatePost,
        marker: roundMarker,
        previousBody,
        outputFile: env.COMMENT_OUT,
      }),
      "utf8",
    );
  }

  const stageStatus =
    status === "unblocked"
      ? "pass"
      : status === "push-failed"
        ? "fail"
        : status === "needs-human" || status === "escalate-max-rounds"
          ? "hold"
          : "skip";
  fs.writeFileSync(
    env.SUMMARY_PAYLOAD,
    JSON.stringify({
      stageId: `factory-unblock (PR #${env.PR_NUMBER || "none"})`,
      status: stageStatus,
      summary,
      metrics: {
        unblockStatus: status,
        round: `${env.ROUND || "0"}/${env.MAX_ROUNDS || "3"}`,
        pushed: env.PUSHED === "true",
        resolvedThreads: resolvedThreadCount,
        headSha:
          (env.NEW_HEAD_SHA || env.OLD_HEAD_SHA || "").slice(0, 12) || "none",
      },
    }),
    "utf8",
  );

  core.setOutput("unblock-status", status);
  core.setOutput("unblock-summary", summary);
  core.setOutput("should-post", String(shouldPost));
  core.setOutput("round-marker", roundMarker);
  core.setOutput("existing-comment-id", existingId);
  core.setOutput("needs-human-label", String(needsHumanLabel));
}

async function publishUnblockUpdate({
  github,
  context,
  core,
  env = process.env,
}) {
  const prNumber = Number.parseInt(env.PR_NUMBER || "", 10);
  if (Number.isInteger(prNumber) && prNumber > 0) {
    if (env.SHOULD_POST === "true") {
      const renderedExists = Boolean(
        env.COMMENT_OUT && fs.existsSync(env.COMMENT_OUT),
      );
      const status =
        sanitizeFallback(env.UNBLOCK_STATUS || "skipped", 64) || "skipped";
      const safeSummary =
        sanitizeFallback(env.UNBLOCK_SUMMARY || "Unblock update", 500) ||
        "Unblock update";
      const safeHeading =
        status === "escalate-max-rounds"
          ? `### Factory Unblock: Escalated (\`${status}\`)`
          : `### Factory Unblock: Round ${sanitizeFallback(env.ROUND || "0", 16)}/${sanitizeFallback(env.MAX_ROUNDS || "3", 16)} (\`${status}\`)`;
      const fallbackLines = [safeHeading, "", safeSummary];
      if (env.MARKER) {
        fallbackLines.push("", env.MARKER);
      }
      const body = renderedExists
        ? fs.readFileSync(env.COMMENT_OUT, "utf8")
        : `${fallbackLines.join("\n")}\n`;
      const existingId = Number.parseInt(env.EXISTING_COMMENT_ID || "", 10);
      if (renderedExists && Number.isInteger(existingId) && existingId > 0) {
        await github.rest.issues.updateComment({
          ...context.repo,
          comment_id: existingId,
          body,
        });
      } else {
        await github.rest.issues.createComment({
          ...context.repo,
          issue_number: prNumber,
          body,
        });
      }
    }
    if (env.NEEDS_HUMAN_LABEL === "true") {
      await github.rest.issues.addLabels({
        ...context.repo,
        issue_number: prNumber,
        labels: ["needs-human"],
      });
    }
  }
  core.setOutput("unblock-status", env.UNBLOCK_STATUS || "skipped");
}

module.exports = {
  publishUnblockUpdate,
  resolveAllowlistedThreads,
  sanitizeFallback,
  stageUnblockPublish,
};
