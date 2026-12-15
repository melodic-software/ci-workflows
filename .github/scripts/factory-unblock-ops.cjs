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
const PUSH_FAILURE_MARKER_RE =
  /<!--\s*factory-unblock-push-failures:\s*(\d+)\s+head=([0-9a-f]{40})\s*-->/giu;
const MARKER_HEAD_RE = /\bhead=([0-9a-f]{40})\b/iu;
const DEFERRAL_MARKER_RE =
  /<!--\s*factory-unblock-deferred:\s*run=\d+\s+head=([0-9a-f]{40})\s*-->/giu;
const SHA_RE = /^[0-9a-f]{40}$/u;
const MAX_PUSH_FAILURES_PER_HEAD = 2;
const TRUSTED_BOTS = new Set(["github-actions", "melodic-automation-lanes"]);
const DEFAULT_PIPELINE_WORKFLOW = "factory-pr-pipeline.yml";

function isTrustedBotComment(comment) {
  const baseLogin = String(comment?.user?.login || "")
    .replace(/\[bot\]$/iu, "")
    .toLowerCase();
  return comment?.user?.type === "Bot" && TRUSTED_BOTS.has(baseLogin);
}

function countPushFailuresForHead(comments, headSha) {
  if (!SHA_RE.test(headSha)) return 0;
  let maxCount = 0;
  let occurrences = 0;
  for (const comment of comments || []) {
    if (!isTrustedBotComment(comment) || typeof comment.body !== "string") {
      continue;
    }
    PUSH_FAILURE_MARKER_RE.lastIndex = 0;
    for (const match of comment.body.matchAll(PUSH_FAILURE_MARKER_RE)) {
      if (String(match[2] || "").toLowerCase() !== headSha) continue;
      const parsed = Number.parseInt(match[1] || "0", 10);
      if (Number.isInteger(parsed) && parsed > maxCount) maxCount = parsed;
      occurrences += 1;
    }
  }
  return Math.max(maxCount, occurrences);
}

function hasDeferralForHead(comments, headSha) {
  return (comments || []).some(
    (comment) =>
      isTrustedBotComment(comment) &&
      [...String(comment.body || "").matchAll(DEFERRAL_MARKER_RE)].some(
        (match) => match[1].toLowerCase() === headSha,
      ),
  );
}

function sanitizeFallback(value, maxLen) {
  return String(value || "")
    .replace(/[\r\n]+/gu, " ")
    .replace(/`/gu, "'")
    .replace(/@/gu, "@\u200B")
    .replace(/</gu, "&lt;")
    .trim()
    .slice(0, maxLen);
}

const DEFAULT_GATE_CHECK_NAME = "CI Status";
const gateCheckName = (env) => env.GATE_CHECK_NAME || DEFAULT_GATE_CHECK_NAME;
const PIPELINE_REUSABLE_WORKFLOW =
  "melodic-software/ci-workflows/.github/workflows/factory-pr-pipeline.yml@main";
const LIVE_RUN_STATUSES = new Set([
  "queued",
  "in_progress",
  "requested",
  "pending",
]);

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function missingVerdictLines(headSha, workflowPath) {
  const head = escapeRegExp(headSha);
  const wf = escapeRegExp(workflowPath);
  return {
    verdict: [
      new RegExp(`^${head}: ${wf} completed with conclusion 'skipped' `, "u"),
      new RegExp(
        `^${head}: ${wf} is (?:queued|in_progress|requested|pending|waiting) \\(`,
        "u",
      ),
      new RegExp(`^${head}: no ${wf} run started on this head `, "u"),
      new RegExp(
        `^${head}: ${wf} did not complete with success; refusing merge\\.$`,
        "u",
      ),
    ],
    other: [
      /^Process completed with exit code \d+\.$/u,
      new RegExp(
        `^no successful [\\w.-]+ status on ${head}; (?!the lanes verdict is )`,
        "u",
      ),
    ],
  };
}

function isMissingPipelineVerdict(unblockContext, headSha, env) {
  const checks = unblockContext?.failingChecks;
  if (!Array.isArray(checks) || checks.length === 0) return false;
  if (String(unblockContext.headSha || "").toLowerCase() !== headSha) {
    return false;
  }
  if ((unblockContext.reviewFindings || []).length > 0) return false;
  if ((unblockContext.unresolvedThreads || []).length > 0) return false;
  const gateName = gateCheckName(env);
  const workflowPath = `.github/workflows/${env.PIPELINE_WORKFLOW || DEFAULT_PIPELINE_WORKFLOW}`;
  const lines = missingVerdictLines(headSha, workflowPath);
  let sawVerdictLine = false;
  for (const check of checks) {
    const excerpt = String(check?.excerpt || "");
    if (check?.name !== gateName || excerpt.endsWith("...")) return false;
    for (const raw of excerpt.split("\n")) {
      const line = raw.trim();
      if (line === "" || /^(?:\S+ )?\[(?:warning|notice)\]/u.test(line)) {
        continue;
      }
      const failure = /^(?:\S+ )?\[failure\]: (.+)$/u.exec(line);
      if (!failure) return false;
      if (lines.verdict.some((re) => re.test(failure[1]))) {
        sawVerdictLine = true;
      } else if (!lines.other.some((re) => re.test(failure[1]))) {
        return false;
      }
    }
  }
  return sawVerdictLine;
}

function supersedingRun(
  runs,
  { headSha, repo, prNumber, workflowPath, trigger },
) {
  const candidates = runs
    .filter(
      (run) =>
        (run?.event === "pull_request" ||
          run?.event === "pull_request_target") &&
        run.path === workflowPath &&
        (run.referenced_workflows || []).some(
          (ref) =>
            ref?.path === PIPELINE_REUSABLE_WORKFLOW &&
            ref?.ref === "refs/heads/main",
        ) &&
        String(run.head_sha || "").toLowerCase() === headSha &&
        run.head_repository?.full_name === repo &&
        ((run.pull_requests || []).length === 0 ||
          run.pull_requests.some((pr) => pr?.number === prNumber)),
    )
    .sort((a, b) => b.id - a.id);
  const newest =
    candidates.find((run) => run.conclusion !== "skipped") || candidates[0];
  if (newest?.event !== "pull_request") return null;
  if (LIVE_RUN_STATUSES.has(newest.status)) return newest;
  if (trigger.path === workflowPath || newest.id === trigger.runId) return null;
  const finished = Date.parse(newest.updated_at || "");
  const triggered = Date.parse(trigger.completedAt || "");
  return newest.status === "completed" &&
    newest.conclusion === "success" &&
    finished > triggered
    ? newest
    : null;
}

async function findSupersedingPipelineRun({ github, context, core, env }) {
  const headSha = String(env.OLD_HEAD_SHA || "")
    .trim()
    .toLowerCase();
  const prNumber = Number.parseInt(env.PR_NUMBER || "", 10);
  if (!SHA_RE.test(headSha) || !env.CONTEXT_FILE) return null;
  let unblockContext;
  try {
    unblockContext = JSON.parse(fs.readFileSync(env.CONTEXT_FILE, "utf8"));
  } catch {
    return null;
  }
  if (!isMissingPipelineVerdict(unblockContext, headSha, env)) return null;
  try {
    const { data } = await github.rest.actions.listWorkflowRuns({
      ...context.repo,
      workflow_id: env.PIPELINE_WORKFLOW || DEFAULT_PIPELINE_WORKFLOW,
      head_sha: headSha,
      per_page: 50,
    });
    return supersedingRun(data?.workflow_runs || [], {
      headSha,
      repo: `${context.repo.owner}/${context.repo.repo}`,
      prNumber,
      workflowPath: `.github/workflows/${env.PIPELINE_WORKFLOW || DEFAULT_PIPELINE_WORKFLOW}`,
      trigger: {
        path: env.TRIGGER_WORKFLOW_PATH || "",
        runId: Number.parseInt(env.TRIGGER_RUN_ID || "", 10),
        completedAt: env.TRIGGER_COMPLETED_AT,
      },
    });
  } catch (err) {
    core.info(
      `Pipeline run lookup for ${headSha} failed; keeping the escalation: ${err.message || err}`,
    );
    return null;
  }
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
  const failureClass = String(env.FAILURE_CLASS || "")
    .trim()
    .toLowerCase();
  const isMaxTurns = env.ELIGIBLE === "true" && failureClass === "max-turns";
  const legFailed =
    env.AGENT_OUTCOME === "failure" ||
    (!env.AGENT_OUTCOME &&
      (env.LEG_RESULT === "failure" || env.LEG_RESULT === "cancelled"));
  const agentLegFailed =
    env.ELIGIBLE === "true" &&
    legFailed &&
    !env.ARTIFACT_NAME &&
    env.PUSHED !== "true" &&
    !pushFailed &&
    !isMaxTurns;
  let comments = null;
  const loadComments = async () => {
    comments ??= await github.paginate(github.rest.issues.listComments, {
      ...context.repo,
      issue_number: prNumber,
      per_page: 100,
    });
    return comments;
  };
  let deferralMarker = "";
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
        escalationReason = escalationReason
          ? `${env.PUSH_REJECTED_REASON}: ${escalationReason}`
          : env.PUSH_REJECTED_REASON;
      } else if (isMaxTurns && env.PUSHED !== "true") {
        status = "needs-human";
        escalationReason =
          escalationReason || "unblock agent exceeded max-turns cap";
      } else if (data.status === "needs-human") {
        status = "needs-human";
        const headSha = String(env.OLD_HEAD_SHA || "").toLowerCase();
        const run =
          hasPatch || !Number.isInteger(prNumber) || prNumber <= 0
            ? null
            : await findSupersedingPipelineRun({ github, context, core, env });
        if (run && hasDeferralForHead(await loadComments(), headSha)) {
          core.info(
            `An earlier unblock already deferred at ${headSha}; escalating.`,
          );
        } else if (run) {
          status = "deferred";
          escalationReason = "";
          deferralMarker = `<!-- factory-unblock-deferred: run=${run.id} head=${headSha} -->`;
          const state =
            run.status === "completed" ? "succeeded" : `is ${run.status}`;
          summary = `Deferred: pull_request pipeline run ${run.id} ${state} at ${headSha.slice(0, 12)}, and the only failure is a missing pipeline verdict. The next required-checks run decides; another missing-verdict failure at this head escalates. If that pipeline run is cancelled, re-run ${gateCheckName(env)} on this head.`;
          core.notice(summary);
        }
      } else if (pushFailed) {
        status = "push-failed";
      } else if (env.PUSHED === "true" || resolvedThreadCount > 0) {
        status = "unblocked";
      } else {
        status = "no-changes";
      }
    }
  } else if (env.ELIGIBLE === "true") {
    if (isMaxTurns && env.PUSHED !== "true") {
      status = "needs-human";
      escalationReason = "unblock agent exceeded max-turns cap";
      summary =
        "Unblock agent exceeded max-turns cap without completing remediation";
    } else if (agentLegFailed) {
      status = "agent-failed";
      summary = `Unblock agent leg failed (${sanitizeFallback(failureClass || "other", 40)}) before returning a result; nothing was changed`;
    } else {
      status =
        env.PUSHED === "true"
          ? "unblocked"
          : pushFailed
            ? "push-failed"
            : "no-changes";
    }
  }

  const isRoundPost =
    status !== "deferred" && env.ELIGIBLE === "true" && Boolean(env.MARKER);
  const isEscalatePost = !isRoundPost && env.SHOULD_ESCALATE === "true";
  const shouldPost =
    Number.isInteger(prNumber) &&
    prNumber > 0 &&
    (isRoundPost || isEscalatePost || status === "deferred");

  let existingId = "";
  let previousBody = "";
  if (shouldPost) {
    const existing = (await loadComments()).find(
      (c) =>
        isTrustedBotComment(c) &&
        typeof c.body === "string" &&
        c.body.includes(STICKY_MARKER),
    );
    if (existing) {
      existingId = String(existing.id);
      previousBody = existing.body || "";
    }
  }

  let pushFailureMarker = "";
  let pushFailureCapReached = false;
  if (status === "push-failed" || status === "agent-failed") {
    const pushNote = agentLegFailed
      ? `unblock agent leg failed (${sanitizeFallback(failureClass || "other", 40)})`
      : env.MINT_OUTCOME === "failure"
        ? "OIDC push token mint failed"
        : "exported patch was not pushed";
    const rawOldHead = String(env.OLD_HEAD_SHA || "")
      .trim()
      .toLowerCase();
    const markerHeadMatch = MARKER_HEAD_RE.exec(String(env.MARKER || ""));
    const targetHeadSha = SHA_RE.test(rawOldHead)
      ? rawOldHead
      : markerHeadMatch
        ? markerHeadMatch[1].toLowerCase()
        : "";
    const nextPushFailures =
      countPushFailuresForHead(comments, targetHeadSha) + 1;
    if (SHA_RE.test(targetHeadSha)) {
      pushFailureMarker = `<!-- factory-unblock-push-failures: ${nextPushFailures} head=${targetHeadSha} -->`;
    }
    if (nextPushFailures >= MAX_PUSH_FAILURES_PER_HEAD) {
      pushFailureCapReached = true;
      status = "needs-human";
      escalationReason = `${pushNote} ${nextPushFailures}/${MAX_PUSH_FAILURES_PER_HEAD} times for head ${targetHeadSha.slice(0, 7) || "unknown"}`;
      summary = `${summary} (${pushNote}; push failure cap ${nextPushFailures}/${MAX_PUSH_FAILURES_PER_HEAD} reached, escalating to needs-human)`;
    } else {
      summary = `${summary} (${pushNote}; push failure ${nextPushFailures}/${MAX_PUSH_FAILURES_PER_HEAD}, round marker omitted for bounded retry)`;
    }
  }

  const roundMarker =
    isRoundPost &&
    (!(pushFailed || agentLegFailed) || pushFailureCapReached || isMaxTurns)
      ? env.MARKER
      : "";
  const needsHumanLabel =
    (isRoundPost && status === "needs-human") || isEscalatePost;

  if (shouldPost) {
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
        pushFailureMarker,
        deferralMarker,
        previousBody,
        outputFile: env.COMMENT_OUT,
      }),
      "utf8",
    );
  }

  const stageStatus =
    status === "unblocked"
      ? "pass"
      : status === "push-failed" || status === "agent-failed"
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
  core.setOutput("push-failure-marker", pushFailureMarker);
  core.setOutput("deferral-marker", deferralMarker);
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
          : status === "deferred"
            ? `### Factory Unblock: Deferred (\`${status}\`)`
            : `### Factory Unblock: Round ${sanitizeFallback(env.ROUND || "0", 16)}/${sanitizeFallback(env.MAX_ROUNDS || "3", 16)} (\`${status}\`)`;
      const fallbackLines = [safeHeading, "", safeSummary];
      if (env.MARKER) {
        fallbackLines.push("", env.MARKER);
      }
      if (env.PUSH_FAILURE_MARKER) {
        fallbackLines.push("", env.PUSH_FAILURE_MARKER);
      }
      if (env.DEFERRAL_MARKER) {
        fallbackLines.push("", env.DEFERRAL_MARKER);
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
  MAX_PUSH_FAILURES_PER_HEAD,
  countPushFailuresForHead,
  publishUnblockUpdate,
  resolveAllowlistedThreads,
  sanitizeFallback,
  stageUnblockPublish,
};
