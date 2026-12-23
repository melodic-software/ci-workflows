import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  buildFailureComment,
  buildIssueOutcomeComment,
  buildRunUrl,
  HOLD_WORK_STATUS_OPTION,
  INFRA_ESCALATED_COOLDOWN_MS,
  INFRA_ESCALATION_ATTEMPT_THRESHOLD,
  INFRA_FIRST_COOLDOWN_MS,
  NEEDS_SPEC_WORK_STATUS_OPTION,
  normalizeFailureClass,
  normalizeWorkStatus,
  parseFailureMarkers,
  RATE_LIMIT_COOLDOWN_MS,
  safeTransitionWorkStatus,
  transitionWorkStatusToNeedsOwnerDecision,
} from "./work-status.mjs";

export * from "./work-status.mjs";

async function listIssueComments(issueClient, repo, issueNumber) {
  if (
    typeof issueClient?.paginate === "function" &&
    typeof issueClient?.rest?.issues?.listComments === "function"
  ) {
    const comments = await issueClient.paginate(
      issueClient.rest.issues.listComments,
      { ...repo, issue_number: issueNumber, per_page: 100 },
    );
    return Array.isArray(comments) ? comments : [];
  }
  if (typeof issueClient?.rest?.issues?.listComments === "function") {
    const res = await issueClient.rest.issues.listComments({
      ...repo,
      issue_number: issueNumber,
      per_page: 100,
    });
    return Array.isArray(res?.data) ? res.data : [];
  }
  return [];
}

async function recordWorkFailure({
  issueClient,
  context,
  core,
  env,
  issueNumber,
  failureClass,
  nowMs,
}) {
  const comments = await listIssueComments(
    issueClient,
    context.repo,
    issueNumber,
  );
  const priorMarkers = parseFailureMarkers(comments.map((c) => c?.body || ""));
  const nonRateLimitMarkers = priorMarkers.filter(
    (m) => m.failureClass !== "rate-limit",
  );
  const priorAttempts = nonRateLimitMarkers.reduce(
    (max, m, idx) => Math.max(max, m.attempt || 0, idx + 1),
    0,
  );
  const attempt = priorAttempts + 1;
  const runUrl = buildRunUrl(context);

  let status = "failed";
  let summary = "";
  let issueAction = "recorded-failure-cooldown";
  let nextAfter = "";
  let targetWorkStatus = "";
  let transition = null;

  if (failureClass === "max-turns") {
    targetWorkStatus = NEEDS_SPEC_WORK_STATUS_OPTION;
    transition = await safeTransitionWorkStatus({
      github: issueClient,
      context,
      core,
      issueNumber,
      targetOptionName: targetWorkStatus,
    });
    status = "needs-spec";
    summary = `Work implementation exceeded maxTurns (attempt ${attempt}); split issue into smaller work items.`;
    issueAction = transition.updated
      ? "escalated-needs-spec"
      : transition.reason === "already-needs-spec"
        ? "escalated-already-needs-spec"
        : transition.reason === "transition-error"
          ? "escalated-work-status-error"
          : "escalated-work-status-missing";
  } else if (failureClass === "rate-limit") {
    nextAfter = new Date(nowMs + RATE_LIMIT_COOLDOWN_MS).toISOString();
    status = "rate-limited";
    summary = `Work implementation hit rate-limit; cooling down until ${nextAfter}.`;
    issueAction = "recorded-rate-limit-cooldown";
  } else {
    const cooldownMs =
      attempt >= INFRA_ESCALATION_ATTEMPT_THRESHOLD
        ? INFRA_ESCALATED_COOLDOWN_MS
        : INFRA_FIRST_COOLDOWN_MS;
    nextAfter = new Date(nowMs + cooldownMs).toISOString();
    if (attempt >= INFRA_ESCALATION_ATTEMPT_THRESHOLD) {
      targetWorkStatus = HOLD_WORK_STATUS_OPTION;
      transition = await safeTransitionWorkStatus({
        github: issueClient,
        context,
        core,
        issueNumber,
        targetOptionName: targetWorkStatus,
      });
      status = "needs-human";
      summary = `Work implementation failed (${failureClass}, attempt ${attempt}); escalated to ${HOLD_WORK_STATUS_OPTION}.`;
      issueAction = transition.updated
        ? "escalated-needs-owner-decision"
        : transition.reason === "already-needs-owner-decision"
          ? "escalated-already-needs-owner-decision"
          : transition.reason === "transition-error"
            ? "escalated-work-status-error"
            : "escalated-work-status-missing";
    } else {
      status = "failed";
      summary = `Work implementation failed (${failureClass}, attempt ${attempt}); cooling down until ${nextAfter}.`;
      issueAction = "recorded-failure-cooldown";
    }
  }

  const { sanitizeInlineText } = await import("#automation-core");
  const body = buildFailureComment({
    failureClass,
    attempt,
    nextAfter,
    slotId: env.SLOT_ID,
    runUrl,
    targetWorkStatus,
    workStatusTransition: transition,
    rejectedReason: sanitizeInlineText(env.PUSH_REJECTED_REASON || ""),
  });
  await issueClient.rest.issues.createComment({
    ...context.repo,
    issue_number: issueNumber,
    body,
  });
  return { status, summary, issueAction };
}

function resolvePublishEnv(rawEnv) {
  const merged = { ...rawEnv };
  const raw = String(rawEnv.OPTIONS_JSON || "").trim();
  if (!raw) return merged;
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPTIONS_JSON must be a JSON object");
  }
  const map = [
    ["selected-issue", "SELECTED_ISSUE"],
    ["slot-id", "SLOT_ID"],
    ["artifact-name", "ARTIFACT_NAME"],
    ["output-dir", "OUTPUT_DIR"],
    ["pushed", "PUSHED"],
    ["branch", "BRANCH"],
    ["default-branch", "DEFAULT_BRANCH"],
    ["normalized-body-file", "NORMALIZED_BODY_FILE"],
    ["summary-payload", "SUMMARY_PAYLOAD"],
    ["resolve-outcome", "RESOLVE_OUTCOME"],
    ["resolve-failure-class", "RESOLVE_FAILURE_CLASS"],
    ["push-work-result", "PUSH_WORK_RESULT"],
    ["push-rejected-reason", "PUSH_REJECTED_REASON"],
  ];
  for (const [optKey, envKey] of map) {
    if (
      (merged[envKey] === undefined || merged[envKey] === "") &&
      Object.hasOwn(parsed, optKey) &&
      parsed[optKey] !== undefined &&
      parsed[optKey] !== null
    ) {
      merged[envKey] = String(parsed[optKey]);
    }
  }
  return merged;
}

export async function publishWork({
  github,
  issueGithub,
  context,
  core,
  env: rawEnv = process.env,
  now = () => Date.now(),
}) {
  const env = resolvePublishEnv(rawEnv);
  const prClient = github;
  const issueClient = issueGithub || github;

  let status = "skipped";
  let tddVerified = "false";
  let tidyDiff = "false";
  let prNumber = "";
  let summary = "No work executed";
  let issueAction = "none";

  const issueRaw = String(env.SELECTED_ISSUE || "").trim();
  const parsedIssue = Number.parseInt(issueRaw, 10);
  const issueNumber =
    /^[1-9][0-9]*$/u.test(issueRaw) && Number.isSafeInteger(parsedIssue)
      ? parsedIssue
      : null;

  const pushWorkFailed =
    String(env.PUSH_WORK_RESULT || "").trim() === "failure";
  const resolveOutcome = String(env.RESOLVE_OUTCOME || "").trim();
  const filePath = env.ARTIFACT_NAME
    ? path.join(env.OUTPUT_DIR || "", env.ARTIFACT_NAME)
    : "";
  const hasArtifact = Boolean(filePath && fs.existsSync(filePath));

  if (hasArtifact && !pushWorkFailed) {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    status = normalizeWorkStatus(data.status);
    const tdd = data.tdd_proof || {};
    tddVerified = String(
      !tdd.applicable || Boolean(tdd.failed_before_fix && tdd.passed_after_fix),
    );
    tidyDiff = String(Boolean(data.tidy_diff_applied));
    const rawSummary = String(data.summary || "").trim();
    summary = rawSummary;
    const escalationReason = String(data.escalation_reason || "").trim();
    const verificationCommands = Array.isArray(data.verification_commands)
      ? data.verification_commands
      : [];
    const runUrl = buildRunUrl(context);

    if (status === "ready") {
      if (env.PUSHED !== "true" || !env.BRANCH) {
        status = "needs-human";
        summary = rawSummary
          ? `Work stage reported ready without an applicable exported patch. ${rawSummary}`
          : "Work stage reported ready without an applicable exported patch";
      } else {
        const bodyFile = env.NORMALIZED_BODY_FILE || "";
        if (!bodyFile || !fs.existsSync(bodyFile)) {
          throw new Error(
            "Normalized PR body file missing; run-automation-core normalize-pr-body must precede publish.",
          );
        }
        const safeBody = fs.readFileSync(bodyFile, "utf8");
        const existing = await prClient.rest.pulls.list({
          ...context.repo,
          head: `${context.repo.owner}:${env.BRANCH}`,
          state: "open",
        });
        if (existing.data.length > 0) {
          prNumber = String(existing.data[0].number);
        } else {
          const { sanitizePlainTitle } = await import("#automation-core");
          const created = await prClient.rest.pulls.create({
            ...context.repo,
            title:
              sanitizePlainTitle(String(data.pr_title || "")) ||
              `feat: resolve issue #${env.SELECTED_ISSUE}`,
            head: env.BRANCH,
            base: env.DEFAULT_BRANCH || "main",
            body: safeBody,
            draft: false,
          });
          prNumber = String(created.data.number);
        }
        issueAction = "pr-opened";
      }
    }

    if (status === "already-fixed" && issueNumber !== null) {
      const body = buildIssueOutcomeComment({
        status,
        slotId: env.SLOT_ID,
        summary,
        escalationReason,
        verificationCommands,
        runUrl,
      });
      await issueClient.rest.issues.createComment({
        ...context.repo,
        issue_number: issueNumber,
        body,
      });
      await issueClient.rest.issues.update({
        ...context.repo,
        issue_number: issueNumber,
        state: "closed",
        state_reason: "completed",
      });
      issueAction = "closed-already-fixed";
    } else if (
      status !== "ready" &&
      status !== "already-fixed" &&
      status !== "skipped" &&
      issueNumber !== null
    ) {
      const transition = await transitionWorkStatusToNeedsOwnerDecision({
        github: issueClient,
        context,
        core,
        issueNumber,
      });
      const body = buildIssueOutcomeComment({
        status,
        slotId: env.SLOT_ID,
        summary,
        escalationReason,
        verificationCommands,
        runUrl,
        workStatusTransition: transition,
      });
      await issueClient.rest.issues.createComment({
        ...context.repo,
        issue_number: issueNumber,
        body,
      });
      issueAction = transition.updated
        ? "escalated-needs-owner-decision"
        : transition.reason === "already-needs-owner-decision"
          ? "escalated-already-needs-owner-decision"
          : "escalated-work-status-missing";
    }
  } else if (
    issueNumber !== null &&
    (pushWorkFailed || resolveOutcome !== "skipped")
  ) {
    const failureClass = pushWorkFailed
      ? "push-work"
      : normalizeFailureClass(env.RESOLVE_FAILURE_CLASS);
    const recorded = await recordWorkFailure({
      issueClient,
      context,
      core,
      env,
      issueNumber,
      failureClass,
      nowMs: now(),
    });
    status = recorded.status;
    summary = recorded.summary;
    issueAction = recorded.issueAction;
  }

  core.setOutput("work-status", status);
  core.setOutput("pr-number", prNumber);
  core.setOutput("tdd-verified", tddVerified);
  core.setOutput("tidy-diff-applied", tidyDiff);

  if (env.SUMMARY_PAYLOAD) {
    fs.writeFileSync(
      env.SUMMARY_PAYLOAD,
      JSON.stringify({
        stageId: `work-implementation (${env.SLOT_ID || "idle"})`,
        status:
          status === "skipped"
            ? "skip"
            : status === "ready" || status === "already-fixed"
              ? "pass"
              : "hold",
        summary: summary || "Work completed",
        metrics: {
          issue: env.SELECTED_ISSUE ? `#${env.SELECTED_ISSUE}` : "none",
          slot: env.SLOT_ID || "none",
          workStatus: status,
          pr: prNumber ? `#${prNumber}` : "none",
          tddVerified: tddVerified === "true",
          prePushTidyDiff: tidyDiff === "true",
        },
      }),
      "utf8",
    );
  }

  return { status, prNumber, tddVerified, tidyDiff, summary, issueAction };
}

export async function publishWorkFromAction({
  github,
  getOctokit,
  context,
  core,
  env = process.env,
}) {
  const issueToken = String(env.ISSUE_TOKEN || "").trim();
  const issueGithub = issueToken ? getOctokit(issueToken) : github;
  return await publishWork({ github, issueGithub, context, core, env });
}
