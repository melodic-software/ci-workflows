import fs from "node:fs";
import process from "node:process";

import {
  CI_STATUS_CHECK_NAME,
  formatApprovalDemand,
  upsertIssueComment,
} from "#automation-core/code-hosting";
import { PR_LABELS } from "#automation-core/work-tracking";

import { createRequest } from "../actions/resolve-pr-review-trigger/request.mjs";
import { readResolvedReviewPolicy } from "./automation-unblock-review-policy.mjs";
import { SHA_RE } from "./automation-unblock-stage-outcome.mjs";
import { sanitizeFallback } from "./automation-unblock-text.mjs";
import { findDemandEnvironment } from "./find-demand-environment.mjs";

const ALLOWED_ESCALATION_LABELS = new Set([PR_LABELS.NEEDS_HUMAN, PR_LABELS.NEEDS_SESSION]);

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

function resolveEscalationLabel(env) {
  const rawEscalationLabel = String(env.ESCALATION_LABEL || "").trim();
  return ALLOWED_ESCALATION_LABELS.has(rawEscalationLabel) ? rawEscalationLabel : "";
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

async function checkStaleEscalationSafe({ github, context, core, env, prNumber, labelToApply }) {
  if (!labelToApply) return null;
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
        `Could not verify live PR state before applying ${labelToApply}: ${error?.message || String(error)}`,
      );
    }
    return null;
  }
}

async function findPersonEnvironment({ github, context, core, env, prNumber }) {
  const token = env.READ_TOKEN || "";
  const request = createRequest({ apiUrl: env.GITHUB_API_URL || "https://api.github.com", token });
  return findDemandEnvironment({
    get: async (route) => (await request(route)).json(),
    readPull: async () =>
      (await github.rest.pulls.get({ ...context.repo, pull_number: prNumber })).data,
    repository: `${context.repo.owner}/${context.repo.repo}`,
    token,
    warn: (message) => core.warning(message),
  });
}

async function holdForEscalation({ findEnvironment, label, ...target }) {
  const { github, context, prNumber } = target;
  const issue = { ...context.repo, issue_number: prNumber };
  const environment = label === PR_LABELS.NEEDS_HUMAN ? await findEnvironment(target) : "";
  if (environment) {
    const body = formatApprovalDemand("repair-agent", environment);
    await github.rest.issues.createComment({ ...issue, body });
    return;
  }
  await github.rest.issues.addLabels({ ...issue, labels: [label] });
}

export async function publishUnblockUpdate({
  github,
  context,
  core,
  env = process.env,
  findEnvironment = findPersonEnvironment,
}) {
  const prNumber = Number.parseInt(env.PR_NUMBER || "", 10);
  const finalStatus = env.UNBLOCK_STATUS || "skipped";
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    core.setOutput("unblock-status", finalStatus);
    return;
  }
  const labelToApply = resolveEscalationLabel(env);
  const staleReason = await checkStaleEscalationSafe({
    github,
    context,
    core,
    env,
    prNumber,
    labelToApply,
  });
  if (staleReason) {
    if (typeof core?.warning === "function") {
      core.warning(`Skipping stale unblock escalation label '${labelToApply}': ${staleReason}.`);
    }
    core.setOutput("unblock-status", "skipped");
    return;
  }
  if (env.SHOULD_POST === "true") {
    await postUnblockComment({ github, context, core, env, prNumber });
  }
  if (labelToApply) {
    const target = { github, context, core, env, prNumber };
    await holdForEscalation({ ...target, findEnvironment, label: labelToApply });
  }
  core.setOutput("unblock-status", finalStatus);
}
