import fs from "node:fs";
import process from "node:process";

import { CI_STATUS_CHECK_NAME, upsertIssueComment } from "#automation-core/code-hosting";

import { readResolvedReviewPolicy } from "./automation-unblock-review-policy.mjs";
import { SHA_RE } from "./automation-unblock-stage-outcome.mjs";
import { sanitizeFallback } from "./automation-unblock-text.mjs";

const OWNER_STOP = "needs-human";
const UNMERGEABLE_STATES = new Set(["dirty", "draft"]);
const MODES_OF_A_FAILED_STATUS = new Set(["fix-checks", "resolve-rejection"]);

const CONVERT_TO_DRAFT_MUTATION = `mutation($pullRequestId: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $pullRequestId }) {
    pullRequest { isDraft }
  }
}`;

const PR_REVIEW_THREADS_QUERY = `query($owner: String!, $repo: String!, $prNumber: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $prNumber) {
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { isResolved }
      }
    }
  }
}`;

async function hasUnresolvedReviewThreads({ github, context, prNumber }) {
  if (typeof github?.graphql !== "function") {
    return true;
  }
  const data = await github.graphql(PR_REVIEW_THREADS_QUERY, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    prNumber,
  });
  const threads = data?.repository?.pullRequest?.reviewThreads;
  if (!threads || threads.pageInfo?.hasNextPage) {
    return true;
  }
  const nodes = threads.nodes ?? [];
  return nodes.some((thread) => !thread?.isResolved);
}

async function isCiStatusGreen({ github, context, headSha }) {
  if (!headSha || typeof github?.rest?.checks?.listForRef !== "function") {
    return false;
  }
  const { data: checkData } = await github.rest.checks.listForRef({
    ...context.repo,
    ref: headSha,
    check_name: CI_STATUS_CHECK_NAME,
    per_page: 20,
  });
  const completed = (checkData?.check_runs ?? []).filter((run) => run?.status === "completed");
  completed.sort((a, b) =>
    String(b?.completed_at || "").localeCompare(String(a?.completed_at || "")),
  );
  return completed[0]?.conclusion === "success";
}

async function detectStaleEscalation({
  github,
  context,
  prNumber,
  targetHeadSha,
  staleBaseVerdict = "",
  triggerEvent = "",
  failedHeadSha = "",
}) {
  if (typeof github?.rest?.pulls?.get !== "function") {
    return null;
  }
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: prNumber });
  if (pr?.state !== "open" || pr.merged) {
    return `PR #${prNumber} is no longer open (state=${pr?.state ?? "unknown"})`;
  }
  const liveHead = String(pr.head?.sha || "")
    .trim()
    .toLowerCase();
  const normalizedTarget = String(targetHeadSha || "")
    .trim()
    .toLowerCase();
  if (SHA_RE.test(normalizedTarget) && liveHead && liveHead !== normalizedTarget) {
    return `PR #${prNumber} head moved from ${normalizedTarget.slice(0, 7)} to ${liveHead.slice(0, 7)}`;
  }
  const normalizedFailedHead = String(failedHeadSha || "")
    .trim()
    .toLowerCase();
  const nonPrHeadCheckBlocker =
    staleBaseVerdict === "escalate-conflict" ||
    triggerEvent === "merge_group" ||
    (SHA_RE.test(normalizedFailedHead) && liveHead && normalizedFailedHead !== liveHead);
  if (
    nonPrHeadCheckBlocker ||
    typeof pr.mergeable !== "boolean" ||
    !pr.mergeable ||
    pr.mergeable_state === "dirty"
  ) {
    return null;
  }
  if (await hasUnresolvedReviewThreads({ github, context, prNumber })) {
    return null;
  }
  if (await isCiStatusGreen({ github, context, headSha: liveHead })) {
    return `${CI_STATUS_CHECK_NAME} is already green with no conflicts or unresolved review threads on head ${liveHead.slice(0, 7)}`;
  }
  return null;
}

async function keepFromMerging({ github, context, prNumber, targetMode }) {
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: prNumber });
  const isFailed = pr.mergeable_state === "blocked" && MODES_OF_A_FAILED_STATUS.has(targetMode);
  if (isFailed || UNMERGEABLE_STATES.has(pr.mergeable_state)) return;
  await github.graphql(CONVERT_TO_DRAFT_MUTATION, { pullRequestId: pr.node_id });
}

function buildFallbackCommentBody(env) {
  const status = sanitizeFallback(env.UNBLOCK_STATUS || "skipped", 64) || "skipped";
  const safeSummary =
    sanitizeFallback(env.UNBLOCK_SUMMARY || "Unblock update", 500) || "Unblock update";
  const safeHeading =
    status === "escalate-max-rounds"
      ? `### Pull Request Unblock: Escalated (\`${status}\`)`
      : `### Pull Request Unblock: Round ${sanitizeFallback(env.ROUND || "0", 16)}/${sanitizeFallback(env.MAX_ROUNDS || String(readResolvedReviewPolicy(env).maxRepairRounds), 16)} (\`${status}\`)`;
  const fallbackLines = [safeHeading, "", safeSummary];
  if (env.MARKER) fallbackLines.push("", env.MARKER);
  if (env.PUSH_FAILURE_MARKER) fallbackLines.push("", env.PUSH_FAILURE_MARKER);
  return `${fallbackLines.join("\n")}\n`;
}

async function postUnblockComment({ github, context, core, env, prNumber }) {
  const renderSucceeded = !env.RENDER_COMMENT_OUTCOME || env.RENDER_COMMENT_OUTCOME === "success";
  const renderedExists = Boolean(
    renderSucceeded && env.COMMENT_OUT && fs.existsSync(env.COMMENT_OUT),
  );
  if (!renderSucceeded && typeof core?.warning === "function") {
    core.warning(
      `render-unblock-comment ended with outcome=${env.RENDER_COMMENT_OUTCOME}; posting fallback unblock comment.`,
    );
  }
  const body = renderedExists
    ? fs.readFileSync(env.COMMENT_OUT, "utf8")
    : buildFallbackCommentBody(env);
  const existingId = Number.parseInt(env.EXISTING_COMMENT_ID || "", 10);
  await upsertIssueComment({
    github,
    repo: context.repo,
    issueNumber: prNumber,
    body,
    existingCommentId:
      renderedExists && Number.isInteger(existingId) && existingId > 0 ? existingId : null,
    tolerateNotFound: true,
  });
}

async function checkStaleEscalationSafe({ github, context, core, env, prNumber, stop }) {
  if (!stop) return null;
  try {
    return await detectStaleEscalation({
      github,
      context,
      prNumber,
      targetHeadSha: env.TARGET_HEAD_SHA || "",
      staleBaseVerdict: String(env.STALE_BASE_VERDICT || "").trim(),
      triggerEvent: String(env.TRIGGER_EVENT || "").trim(),
      failedHeadSha: env.FAILED_HEAD_SHA || "",
    });
  } catch (error) {
    if (typeof core?.warning === "function") {
      core.warning(
        `Could not verify live PR state before the stop ${stop}: ${error?.message || String(error)}`,
      );
    }
    return null;
  }
}

export async function publishUnblockUpdate({ github, context, core, env = process.env }) {
  const prNumber = Number.parseInt(env.PR_NUMBER || "", 10);
  const finalStatus = env.UNBLOCK_STATUS || "skipped";
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    core.setOutput("unblock-status", finalStatus);
    return;
  }
  const labelToApply = env.ESCALATION_LABEL === "needs-session" ? env.ESCALATION_LABEL : "";
  const stop = finalStatus === OWNER_STOP ? OWNER_STOP : labelToApply;
  const staleReason = await checkStaleEscalationSafe({
    github,
    context,
    core,
    env,
    prNumber,
    stop,
  });
  if (staleReason) {
    if (typeof core?.warning === "function") {
      core.warning(`Skipping stale unblock stop '${stop}': ${staleReason}.`);
    }
    core.setOutput("unblock-status", "skipped");
    return;
  }
  if (env.SHOULD_POST === "true") {
    await postUnblockComment({ github, context, core, env, prNumber });
  }
  if (stop === OWNER_STOP) {
    await keepFromMerging({ github, context, prNumber, targetMode: env.TARGET_MODE });
  }
  if (labelToApply) {
    await github.rest.issues.addLabels({
      ...context.repo,
      issue_number: prNumber,
      labels: [labelToApply],
    });
  }
  core.setOutput("unblock-status", finalStatus);
}
