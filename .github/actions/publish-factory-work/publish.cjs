"use strict";

const fs = require("node:fs");
const path = require("node:path");

const WORK_STATUS_FIELD_NAME = "work status";
const HOLD_WORK_STATUS_OPTION = "needs-owner-decision";
const FIELD_API_VERSION = "2026-03-10";
const OUTCOME_COMMENT_MARKER = "<!-- factory-work-outcome -->";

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
}) {
  const heading =
    status === "already-fixed"
      ? "### Factory Work: Already Fixed"
      : `### Factory Work: Escalated (${status})`;
  const actionLine =
    status === "already-fixed"
      ? "Closing this issue as completed because the fix is already present."
      : `Transitioning \`Work status\` to \`${HOLD_WORK_STATUS_OPTION}\` so this issue is not re-queued automatically.`;

  const lines = [
    OUTCOME_COMMENT_MARKER,
    heading,
    "",
    `- **Status:** \`${status}\``,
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

async function transitionWorkStatusToNeedsOwnerDecision({
  github,
  context,
  core,
  issueNumber,
}) {
  const data = await github.graphql(ISSUE_WORK_STATUS_QUERY, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    number: issueNumber,
  });

  const issueNode = data?.repository?.issue || null;
  const currentNodes = issueNode?.issueFieldValues?.nodes || [];
  const existingWorkStatusNode = currentNodes.find(
    (node) =>
      String(node?.field?.name || "")
        .trim()
        .toLowerCase() === WORK_STATUS_FIELD_NAME,
  );
  const currentValue = String(existingWorkStatusNode?.name || "")
    .trim()
    .toLowerCase();
  if (currentValue === HOLD_WORK_STATUS_OPTION) {
    return {
      updated: false,
      reason: "already-needs-owner-decision",
      value: HOLD_WORK_STATUS_OPTION,
    };
  }

  const fields = data?.repository?.issueFields?.nodes || [];
  const workStatusField = fields.find(
    (field) =>
      String(field?.name || "")
        .trim()
        .toLowerCase() === WORK_STATUS_FIELD_NAME,
  );
  const targetOption = (workStatusField?.options || []).find(
    (option) =>
      String(option?.name || "")
        .trim()
        .toLowerCase() === HOLD_WORK_STATUS_OPTION,
  );

  if (!workStatusField || !targetOption) {
    core?.warning?.(
      `Could not transition issue #${issueNumber} Work status to ${HOLD_WORK_STATUS_OPTION}: repository issue field or option not found.`,
    );
    return {
      updated: false,
      reason: "field-or-option-missing",
      value: "",
    };
  }

  const numericFieldId = Number(workStatusField.fullDatabaseId);
  if (
    Number.isSafeInteger(numericFieldId) &&
    numericFieldId > 0 &&
    typeof github.request === "function"
  ) {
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
    return {
      updated: true,
      mechanism: "rest",
      value: targetOption.name,
    };
  }

  const issueId = issueNode?.id;
  if (!issueId || !workStatusField.id || !targetOption.id) {
    throw new Error(
      `Cannot update Work status on issue #${issueNumber}: missing GraphQL IDs and REST field_id.`,
    );
  }

  const mutation = existingWorkStatusNode
    ? UPDATE_ISSUE_FIELD_MUTATION
    : CREATE_ISSUE_FIELD_MUTATION;
  await github.graphql(mutation, {
    issueId,
    fieldId: workStatusField.id,
    optionId: targetOption.id,
  });
  return {
    updated: true,
    mechanism: existingWorkStatusNode ? "graphql-update" : "graphql-create",
    value: targetOption.name,
  };
}

async function publishWork({
  github,
  issueGithub,
  context,
  core,
  env = process.env,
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

  if (env.ARTIFACT_NAME) {
    const filePath = path.join(env.OUTPUT_DIR || "", env.ARTIFACT_NAME);
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
      status = String(data.status || "needs-human").trim() || "needs-human";
      const tdd = data.tdd_proof || {};
      tddVerified = String(
        !tdd.applicable ||
          Boolean(tdd.failed_before_fix && tdd.passed_after_fix),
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
        await transitionWorkStatusToNeedsOwnerDecision({
          github: issueClient,
          context,
          core,
          issueNumber,
        });
        issueAction = "escalated-needs-owner-decision";
      }
    }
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

  return {
    status,
    prNumber,
    tddVerified,
    tidyDiff,
    summary,
    issueAction,
  };
}

module.exports = {
  FIELD_API_VERSION,
  HOLD_WORK_STATUS_OPTION,
  OUTCOME_COMMENT_MARKER,
  buildIssueOutcomeComment,
  publishWork,
  sanitizeCommentText,
  transitionWorkStatusToNeedsOwnerDecision,
};
