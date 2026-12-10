"use strict";

const fs = require("node:fs");
const path = require("node:path");

const WORK_STATUS_FIELD_NAME = "work status";
const HOLD_WORK_STATUS_OPTION = "needs-owner-decision";
const NEEDS_SPEC_WORK_STATUS_OPTION = "needs-spec";
const FIELD_API_VERSION = "2026-03-10";
const OUTCOME_COMMENT_MARKER = "<!-- factory-work-outcome -->";
const FAILURE_MARKER_PATTERN = /<!--\s*factory-work-failure\b([^>]*?)-->/giu;
const FAILURE_TOKEN_PATTERN = /\b([a-z][a-z0-9-]*)=([^\s]+)/giu;
const RATE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000;
const INFRA_FIRST_COOLDOWN_MS = 30 * 60 * 1000;
const INFRA_ESCALATED_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const INFRA_ESCALATION_ATTEMPT_THRESHOLD = 2;
const ALLOWED_WORK_STATUSES = new Set([
  "ready",
  "already-fixed",
  "needs-human",
  "blocked",
  "skipped",
]);

function normalizeWorkStatus(raw) {
  const value = String(raw || "").trim();
  return ALLOWED_WORK_STATUSES.has(value) ? value : "needs-human";
}

function normalizeFailureClass(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return cleaned || "other";
}

function parseFailureMarkers(commentBodies) {
  const markers = [];
  for (const body of commentBodies || []) {
    const text = String(body || "");
    FAILURE_MARKER_PATTERN.lastIndex = 0;
    for (const match of text.matchAll(FAILURE_MARKER_PATTERN)) {
      const attrs = {};
      const attrText = match[1] || "";
      for (const token of attrText.matchAll(FAILURE_TOKEN_PATTERN)) {
        attrs[token[1].toLowerCase()] = token[2];
      }
      const attemptRaw = Number.parseInt(attrs.attempt || "", 10);
      markers.push({
        failureClass: attrs.class ? normalizeFailureClass(attrs.class) : "",
        attempt:
          Number.isSafeInteger(attemptRaw) && attemptRaw > 0 ? attemptRaw : 0,
        nextAfter: attrs["next-after"] || "",
      });
    }
  }
  return markers;
}

function formatFailureMarker({ failureClass, attempt, nextAfter }) {
  const parts = ["factory-work-failure"];
  if (failureClass) parts.push(`class=${failureClass}`);
  if (Number.isSafeInteger(attempt) && attempt > 0) {
    parts.push(`attempt=${attempt}`);
  }
  if (nextAfter) parts.push(`next-after=${nextAfter}`);
  return `<!-- ${parts.join(" ")} -->`;
}

const ISSUE_WORK_STATUS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { id issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { id name } } } } } } issueFields(first: 50) { nodes { ... on IssueFieldSingleSelect { id fullDatabaseId name options { id name } } } } } }";

const UPDATE_ISSUE_FIELD_MUTATION =
  "mutation($issueId: ID!, $fieldId: ID!, $optionId: ID!) { updateIssueFieldValue(input: { issueId: $issueId, issueField: { fieldId: $fieldId, singleSelectOptionId: $optionId } }) { issueFieldValue { ... on IssueFieldSingleSelectValue { name } } } }";

const CREATE_ISSUE_FIELD_MUTATION =
  "mutation($issueId: ID!, $fieldId: ID!, $optionId: ID!) { createIssueFieldValue(input: { issueId: $issueId, issueField: { fieldId: $fieldId, singleSelectOptionId: $optionId } }) { issueFieldValue { ... on IssueFieldSingleSelectValue { name } } } }";

function sanitizeCommentText(raw) {
  return String(raw || "")
    .replace(/\s*\u2014\s*/gu, " - ")
    .replaceAll(/@(?!\u200b)/gu, "@\u200b")
    .trim();
}

function buildRunUrl(context) {
  const serverUrl = String(context?.serverUrl || "").replace(/\/+$/u, "");
  const owner = context?.repo?.owner;
  const repo = context?.repo?.repo;
  const runId = context?.runId;
  if (!serverUrl || !owner || !repo || !runId) return "";
  return `${serverUrl}/${owner}/${repo}/actions/runs/${runId}`;
}

function buildIssueOutcomeComment({
  status,
  slotId,
  summary,
  escalationReason,
  verificationCommands,
  runUrl,
  workStatusTransition,
}) {
  const safeStatus = sanitizeCommentText(status) || "needs-human";
  const heading =
    safeStatus === "already-fixed"
      ? "### Factory Work: Already Fixed"
      : `### Factory Work: Escalated (${safeStatus})`;
  let actionLine = `Transitioned \`Work status\` to \`${HOLD_WORK_STATUS_OPTION}\` so this issue is not re-queued automatically.`;
  if (safeStatus === "already-fixed") {
    actionLine =
      "Closing this issue as completed because the fix is already present.";
  } else if (workStatusTransition?.reason === "already-needs-owner-decision") {
    actionLine = `\`Work status\` is already \`${HOLD_WORK_STATUS_OPTION}\`; leaving this issue parked for owner review.`;
  } else if (workStatusTransition && !workStatusTransition.updated) {
    actionLine = `Could not transition \`Work status\` to \`${HOLD_WORK_STATUS_OPTION}\` because the repository field or option is unavailable.`;
  }

  const lines = [
    OUTCOME_COMMENT_MARKER,
    heading,
    "",
    `- **Status:** \`${safeStatus}\``,
    `- **Slot:** \`${slotId || "none"}\``,
  ];
  if (runUrl) {
    lines.push(`- **Run:** ${runUrl}`);
  }
  lines.push("", actionLine);

  const safeSummary = sanitizeCommentText(summary);
  if (safeSummary) {
    lines.push("", "#### Summary", "", safeSummary);
  }

  const safeEscalation = sanitizeCommentText(escalationReason);
  if (safeEscalation) {
    lines.push("", "#### Escalation Reason", "", safeEscalation);
  }

  const safeCommands = Array.isArray(verificationCommands)
    ? verificationCommands
        .map((cmd) => sanitizeCommentText(cmd))
        .filter(Boolean)
        .slice(0, 20)
    : [];
  if (safeCommands.length > 0) {
    lines.push("", "#### Verification Commands", "");
    for (const cmd of safeCommands) {
      lines.push(`- \`${cmd.replaceAll("`", "'")}\``);
    }
  }

  return `${lines.join("\n")}\n`;
}

function buildFailureComment({
  failureClass,
  attempt,
  nextAfter,
  slotId,
  runUrl,
  targetWorkStatus,
  workStatusTransition,
}) {
  const marker = formatFailureMarker({
    failureClass,
    attempt: failureClass === "rate-limit" ? 0 : attempt,
    nextAfter,
  });
  let heading = `### Factory Work: Failure (${failureClass})`;
  let detailLine = "";
  if (failureClass === "max-turns") {
    heading = "### Factory Work: Exceeded maxTurns (Needs Split)";
    detailLine =
      "Factory Work exceeded its `maxTurns` budget without producing a completed patch. Split this issue into smaller, single-scope work items before re-queuing.";
  } else if (failureClass === "rate-limit") {
    heading = "### Factory Work: Rate-Limited (Cooldown)";
    detailLine = `Factory Work hit a provider rate limit. Leaving \`Work status\` unchanged and cooling down until \`${nextAfter}\` before retrying.`;
  } else if (targetWorkStatus) {
    heading = `### Factory Work: Circuit Breaker Escalated (${failureClass})`;
    detailLine = `Factory Work failed on attempt ${attempt} (${failureClass}) with cooldown until \`${nextAfter}\`.`;
  } else {
    detailLine = `Factory Work failed on attempt ${attempt} (${failureClass}). Cooling down until \`${nextAfter}\` before automatic retry.`;
  }

  let transitionLine = "";
  if (targetWorkStatus) {
    if (workStatusTransition?.reason === `already-${targetWorkStatus}`) {
      transitionLine = `\`Work status\` is already \`${targetWorkStatus}\`; leaving this issue parked.`;
    } else if (workStatusTransition?.reason === "transition-error") {
      transitionLine = `Could not transition \`Work status\` to \`${targetWorkStatus}\` due to an API error; the failure marker prevents automatic re-queuing.`;
    } else if (workStatusTransition && !workStatusTransition.updated) {
      transitionLine = `Could not transition \`Work status\` to \`${targetWorkStatus}\` because the repository field or option is unavailable.`;
    } else {
      transitionLine = `Transitioned \`Work status\` to \`${targetWorkStatus}\` so this issue is not re-queued automatically.`;
    }
  }

  const lines = [
    marker,
    heading,
    "",
    `- **Failure Class:** \`${failureClass}\``,
    `- **Slot:** \`${slotId || "none"}\``,
  ];
  if (failureClass !== "rate-limit") {
    lines.push(`- **Attempt:** \`${attempt}\``);
  }
  if (nextAfter) {
    lines.push(`- **Next Retry After:** \`${nextAfter}\``);
  }
  if (runUrl) {
    lines.push(`- **Run:** ${runUrl}`);
  }
  lines.push("", detailLine);
  if (transitionLine) {
    lines.push("", transitionLine);
  }
  return `${lines.join("\n")}\n`;
}

async function listIssueComments(issueClient, repo, issueNumber) {
  if (
    typeof issueClient?.paginate === "function" &&
    typeof issueClient?.rest?.issues?.listComments === "function"
  ) {
    const comments = await issueClient.paginate(
      issueClient.rest.issues.listComments,
      {
        ...repo,
        issue_number: issueNumber,
        per_page: 100,
      },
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

function findByLowerName(items, selector, target) {
  return (items || []).find(
    (item) =>
      String(selector(item) || "")
        .trim()
        .toLowerCase() === target,
  );
}

async function transitionWorkStatus({
  github,
  context,
  core,
  issueNumber,
  targetOptionName = HOLD_WORK_STATUS_OPTION,
}) {
  const normalizedTarget = String(targetOptionName || "")
    .trim()
    .toLowerCase();
  const data = await github.graphql(ISSUE_WORK_STATUS_QUERY, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    number: issueNumber,
  });

  const issueNode = data?.repository?.issue || null;
  const existingWorkStatusNode = findByLowerName(
    issueNode?.issueFieldValues?.nodes,
    (node) => node?.field?.name,
    WORK_STATUS_FIELD_NAME,
  );
  const currentValue = String(existingWorkStatusNode?.name || "")
    .trim()
    .toLowerCase();
  if (currentValue === normalizedTarget) {
    return {
      updated: false,
      reason: `already-${normalizedTarget}`,
      value: normalizedTarget,
    };
  }

  const workStatusField = findByLowerName(
    data?.repository?.issueFields?.nodes,
    (f) => f?.name,
    WORK_STATUS_FIELD_NAME,
  );
  const targetOption = findByLowerName(
    workStatusField?.options,
    (o) => o?.name,
    normalizedTarget,
  );

  if (!workStatusField || !targetOption) {
    core?.warning?.(
      `Could not transition issue #${issueNumber} Work status to ${normalizedTarget}: repository issue field or option not found.`,
    );
    return { updated: false, reason: "field-or-option-missing", value: "" };
  }

  const numericFieldId = Number(workStatusField.fullDatabaseId);
  const canRest =
    Number.isSafeInteger(numericFieldId) &&
    numericFieldId > 0 &&
    typeof github.request === "function";
  const issueId = issueNode?.id;
  const canGraphql = Boolean(issueId && workStatusField.id && targetOption.id);
  if (canRest) {
    try {
      await github.request(
        "POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values",
        {
          owner: context.repo.owner,
          repo: context.repo.repo,
          issue_number: issueNumber,
          headers: { "X-GitHub-Api-Version": FIELD_API_VERSION },
          issue_field_values: [
            { field_id: numericFieldId, value: targetOption.name },
          ],
        },
      );
      return { updated: true, mechanism: "rest", value: targetOption.name };
    } catch (restError) {
      if (!canGraphql) throw restError;
      core?.warning?.(
        `REST issue-field-values write failed for issue #${issueNumber} (${restError?.message || restError}); falling back to GraphQL mutation.`,
      );
    }
  }
  if (!canGraphql) {
    throw new Error(
      `Cannot update Work status on issue #${issueNumber}: missing GraphQL IDs and REST field_id.`,
    );
  }
  await github.graphql(
    existingWorkStatusNode
      ? UPDATE_ISSUE_FIELD_MUTATION
      : CREATE_ISSUE_FIELD_MUTATION,
    { issueId, fieldId: workStatusField.id, optionId: targetOption.id },
  );
  return {
    updated: true,
    mechanism: existingWorkStatusNode ? "graphql-update" : "graphql-create",
    value: targetOption.name,
  };
}

async function transitionWorkStatusToNeedsOwnerDecision({
  github,
  context,
  core,
  issueNumber,
}) {
  return transitionWorkStatus({
    github,
    context,
    core,
    issueNumber,
    targetOptionName: HOLD_WORK_STATUS_OPTION,
  });
}

async function safeTransitionWorkStatus({
  github,
  context,
  core,
  issueNumber,
  targetOptionName,
}) {
  try {
    return await transitionWorkStatus({
      github,
      context,
      core,
      issueNumber,
      targetOptionName,
    });
  } catch (error) {
    core?.warning?.(
      `Could not transition issue #${issueNumber} Work status to ${targetOptionName}: ${error?.message || error}`,
    );
    return { updated: false, reason: "transition-error", value: "" };
  }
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
    summary = `Factory Work exceeded maxTurns (attempt ${attempt}); split issue into smaller work items.`;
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
    summary = `Factory Work hit rate-limit; cooling down until ${nextAfter}.`;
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
      summary = `Factory Work failed (${failureClass}, attempt ${attempt}); escalated to ${HOLD_WORK_STATUS_OPTION}.`;
      issueAction = transition.updated
        ? "escalated-needs-owner-decision"
        : transition.reason === "already-needs-owner-decision"
          ? "escalated-already-needs-owner-decision"
          : transition.reason === "transition-error"
            ? "escalated-work-status-error"
            : "escalated-work-status-missing";
    } else {
      status = "failed";
      summary = `Factory Work failed (${failureClass}, attempt ${attempt}); cooling down until ${nextAfter}.`;
      issueAction = "recorded-failure-cooldown";
    }
  }

  const body = buildFailureComment({
    failureClass,
    attempt,
    nextAfter,
    slotId: env.SLOT_ID,
    runUrl,
    targetWorkStatus,
    workStatusTransition: transition,
  });
  await issueClient.rest.issues.createComment({
    ...context.repo,
    issue_number: issueNumber,
    body,
  });

  return { status, summary, issueAction };
}

async function publishWork({
  github,
  issueGithub,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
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
          ? `Work leg reported ready without an applicable exported patch. ${rawSummary}`
          : "Work leg reported ready without an applicable exported patch";
      } else {
        const bodyFile = env.NORMALIZED_BODY_FILE || "";
        if (!bodyFile || !fs.existsSync(bodyFile)) {
          throw new Error(
            "Normalized PR body file missing; run-factory-core normalize-pr-body must precede publish.",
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
          const created = await prClient.rest.pulls.create({
            ...context.repo,
            title: String(
              data.pr_title || `feat: resolve issue #${env.SELECTED_ISSUE}`,
            ),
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
        stageId: `factory-work (${env.SLOT_ID || "idle"})`,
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

module.exports = {
  FIELD_API_VERSION,
  HOLD_WORK_STATUS_OPTION,
  INFRA_ESCALATED_COOLDOWN_MS,
  INFRA_ESCALATION_ATTEMPT_THRESHOLD,
  INFRA_FIRST_COOLDOWN_MS,
  NEEDS_SPEC_WORK_STATUS_OPTION,
  OUTCOME_COMMENT_MARKER,
  RATE_LIMIT_COOLDOWN_MS,
  buildFailureComment,
  buildIssueOutcomeComment,
  formatFailureMarker,
  parseFailureMarkers,
  publishWork,
  sanitizeCommentText,
  transitionWorkStatus,
  transitionWorkStatusToNeedsOwnerDecision,
};
