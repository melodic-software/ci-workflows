import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

export const WORK_STATUS_FIELD_NAME = "work status";
export const HOLD_WORK_STATUS_OPTION = "needs-owner-decision";
export const NEEDS_SPEC_WORK_STATUS_OPTION = "needs-spec";
export const FIELD_API_VERSION = "2026-03-10";
export const OUTCOME_COMMENT_MARKER = "<!-- automation-work-outcome -->";
export const CHECKPOINT_COMMENT_MARKER = "<!-- automation-checkpoint:v1 -->";
export const REJECTED_REASON_PREFIX = "Nothing was pushed: ";
export const RATE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000;
export const INFRA_FIRST_COOLDOWN_MS = 30 * 60 * 1000;
export const INFRA_ESCALATED_COOLDOWN_MS = 2 * 60 * 60 * 1000;
export const INFRA_ESCALATION_ATTEMPT_THRESHOLD = 2;

const ALLOWED_WORK_STATUSES = new Set([
  "ready",
  "already-fixed",
  "needs-human",
  "blocked",
  "skipped",
]);

const ISSUE_WORK_STATUS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { id issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { id name } } } } } } issueFields(first: 50) { nodes { ... on IssueFieldSingleSelect { id fullDatabaseId name options { id name } } } } } }";

const UPDATE_ISSUE_FIELD_MUTATION =
  "mutation($issueId: ID!, $fieldId: ID!, $optionId: ID!) { updateIssueFieldValue(input: { issueId: $issueId, issueField: { fieldId: $fieldId, singleSelectOptionId: $optionId } }) { issueFieldValue { ... on IssueFieldSingleSelectValue { name } } } }";

const CREATE_ISSUE_FIELD_MUTATION =
  "mutation($issueId: ID!, $fieldId: ID!, $optionId: ID!) { createIssueFieldValue(input: { issueId: $issueId, issueField: { fieldId: $fieldId, singleSelectOptionId: $optionId } }) { issueFieldValue { ... on IssueFieldSingleSelectValue { name } } } }";

export function normalizeWorkStatus(raw) {
  const value = String(raw || "").trim();
  return ALLOWED_WORK_STATUSES.has(value) ? value : "needs-human";
}

export { normalizeFailureClass, parseFailureMarkers } from "../../scripts/work-failure-markers.mjs";

export function formatFailureMarker({ failureClass, attempt, nextAfter }) {
  const parts = ["automation-work-failure"];
  if (failureClass) parts.push(`class=${failureClass}`);
  if (Number.isSafeInteger(attempt) && attempt > 0) {
    parts.push(`attempt=${attempt}`);
  }
  if (nextAfter) parts.push(`next-after=${nextAfter}`);
  return `<!-- ${parts.join(" ")} -->`;
}

export function sanitizeCommentText(raw) {
  return String(raw || "")
    .replace(/\s*\u2014\s*/gu, " - ")
    .replaceAll(/@(?!\u200b)/gu, "@\u200b")
    .trim();
}

export function buildRunUrl(context) {
  const serverUrl = String(context?.serverUrl || "").replace(/\/+$/u, "");
  const owner = context?.repo?.owner;
  const repo = context?.repo?.repo;
  const runId = context?.runId;
  if (!serverUrl || !owner || !repo || !runId) return "";
  return `${serverUrl}/${owner}/${repo}/actions/runs/${runId}`;
}

function describeOutcomeAction(safeStatus, workStatusTransition) {
  let actionLine = `Transitioned \`Work status\` to \`${HOLD_WORK_STATUS_OPTION}\`.`;
  if (safeStatus === "already-fixed") {
    actionLine = "Closing this issue as completed because the fix is already present.";
  } else if (workStatusTransition?.reason === "already-needs-owner-decision") {
    actionLine = `\`Work status\` is already \`${HOLD_WORK_STATUS_OPTION}\`; leaving this issue parked for owner review.`;
  } else if (workStatusTransition?.reason === "transition-error") {
    actionLine = `Could not transition \`Work status\` to \`${HOLD_WORK_STATUS_OPTION}\` due to an API error.`;
  } else if (workStatusTransition && !workStatusTransition.updated) {
    actionLine = `Could not transition \`Work status\` to \`${HOLD_WORK_STATUS_OPTION}\` because the repository field or option is unavailable.`;
  }
  return actionLine;
}

export function buildIssueOutcomeComment({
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
      ? "### Automation Work: Already Fixed"
      : `### Automation Work: Escalated (${safeStatus})`;
  const actionLines = [
    describeOutcomeAction(safeStatus, workStatusTransition),
    describeBuildLabel(workStatusTransition),
  ].filter(Boolean);

  const lines = [
    OUTCOME_COMMENT_MARKER,
    heading,
    "",
    `- **Status:** \`${safeStatus}\``,
    `- **Slot:** \`${slotId || "none"}\``,
  ];
  if (runUrl) lines.push(`- **Run:** ${runUrl}`);
  for (const line of actionLines) lines.push("", line);

  const safeSummary = sanitizeCommentText(summary);
  if (safeSummary) lines.push("", "#### Summary", "", safeSummary);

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

export function buildCheckpointComment({
  branch,
  patchArtifact,
  failureClass,
  runId,
  runUrl,
  pushed,
  rejectedReason,
}) {
  const safeBranch = sanitizeCommentText(branch);
  const safePatch = sanitizeCommentText(patchArtifact);
  const safeReason = sanitizeCommentText(failureClass || "interrupted");
  const safeRejected = sanitizeCommentText(rejectedReason || "");
  const lines = [
    CHECKPOINT_COMMENT_MARKER,
    "### Automation Work: WIP Checkpoint Saved",
    "",
    `- **Reason:** \`${safeReason}\``,
  ];
  if (pushed && safeBranch) {
    lines.push(`- **WIP Branch:** \`${safeBranch}\` (next run resumes from this branch)`);
  }
  if (safeRejected) {
    lines.push(`- **Checkpoint Push Skipped:** ${safeRejected}`);
  }
  if (safePatch) {
    lines.push(`- **Checkpoint Patch Artifact:** \`${safePatch}\``);
  }
  if (runUrl) {
    lines.push(`- **Run:** ${runUrl}`);
  }
  if (runId && safePatch && !safeRejected) {
    const safeRunId = String(runId).replace(/[^0-9]/gu, "");
    const safeFile = safePatch.replace(/[^A-Za-z0-9._-]/gu, "");
    lines.push(
      "",
      "#### Resume Locally",
      "",
      "Read the downloaded patch before you apply it:",
      "",
      "```bash",
      `gh run download ${safeRunId} -n ${safeFile}`,
      `git apply --stat ${safeFile} && git apply ${safeFile}`,
      "```",
    );
  }
  return `${lines.join("\n")}\n`;
}

export function buildFailureComment({
  failureClass,
  attempt,
  nextAfter,
  slotId,
  runUrl,
  targetWorkStatus,
  workStatusTransition,
  rejectedReason,
}) {
  const marker = formatFailureMarker({
    failureClass,
    attempt: failureClass === "rate-limit" ? 0 : attempt,
    nextAfter,
  });
  let heading = `### Automation Work: Failure (${failureClass})`;
  let detailLine = `Work implementation failed on attempt ${attempt} (${failureClass}). Cooling down until \`${nextAfter}\` before automatic retry.`;
  if (failureClass === "max-turns") {
    if (targetWorkStatus) {
      heading = "### Automation Work: Exhausted maxTurns Budget (Needs Review)";
      detailLine =
        "Work implementation exhausted its `maxTurns` budget without producing a completed patch. Audit whether `maxTurns` is undersized for this task or split the issue into smaller work items before re-queuing.";
    } else {
      heading = "### Automation Work: maxTurns Reached With WIP Checkpoint";
      detailLine = `Work implementation hit its \`maxTurns\` budget on attempt ${attempt} and saved a resumable WIP checkpoint. Cooling down until \`${nextAfter}\` before automatic continuation.`;
    }
  } else if (failureClass === "rate-limit") {
    heading = "### Automation Work: Rate-Limited (Cooldown)";
    detailLine = `Work implementation hit a provider rate limit. Leaving \`Work status\` unchanged and cooling down until \`${nextAfter}\` before retrying.`;
  } else if (targetWorkStatus) {
    heading = `### Automation Work: Circuit Breaker Escalated (${failureClass})`;
    detailLine = `Work implementation failed on attempt ${attempt} (${failureClass}) with cooldown until \`${nextAfter}\`.`;
  }

  const transitionLine = describeFailureTransition(targetWorkStatus, workStatusTransition);

  const lines = [
    marker,
    heading,
    "",
    `- **Failure Class:** \`${failureClass}\``,
    `- **Slot:** \`${slotId || "none"}\``,
  ];
  if (failureClass !== "rate-limit") lines.push(`- **Attempt:** \`${attempt}\``);
  if (nextAfter) lines.push(`- **Next Retry After:** \`${nextAfter}\``);
  if (runUrl) lines.push(`- **Run:** ${runUrl}`);
  lines.push("", detailLine);
  if (rejectedReason) lines.push("", `${REJECTED_REASON_PREFIX}${rejectedReason}`);
  if (transitionLine) lines.push("", transitionLine);
  const buildLabelLine = describeBuildLabel(workStatusTransition);
  if (buildLabelLine) lines.push("", buildLabelLine);
  return `${lines.join("\n")}\n`;
}

function findByLowerName(items, selector, target) {
  return (items || []).find(
    (item) =>
      String(selector(item) || "")
        .trim()
        .toLowerCase() === target,
  );
}

export async function transitionWorkStatus({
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
    return { updated: false, reason: `already-${normalizedTarget}`, value: normalizedTarget };
  }
  const workStatusField = findByLowerName(
    data?.repository?.issueFields?.nodes,
    (f) => f?.name,
    WORK_STATUS_FIELD_NAME,
  );
  const targetOption = findByLowerName(workStatusField?.options, (o) => o?.name, normalizedTarget);
  if (!workStatusField || !targetOption) {
    core?.warning?.(
      `Could not transition issue #${issueNumber} Work status to ${normalizedTarget}: repository issue field or option not found.`,
    );
    return { updated: false, reason: "field-or-option-missing", value: "" };
  }
  return writeWorkStatus({
    github,
    context,
    core,
    issueNumber,
    issueNode,
    workStatusField,
    targetOption,
    existingWorkStatusNode,
  });
}

async function writeWorkStatus({
  github,
  context,
  core,
  issueNumber,
  issueNode,
  workStatusField,
  targetOption,
  existingWorkStatusNode,
}) {
  const numericFieldId = Number(workStatusField.fullDatabaseId);
  const canRest =
    Number.isSafeInteger(numericFieldId) &&
    numericFieldId > 0 &&
    typeof github.request === "function";
  const issueId = issueNode?.id;
  const canGraphql = Boolean(issueId && workStatusField.id && targetOption.id);
  if (canRest) {
    try {
      await github.request("POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values", {
        owner: context.repo.owner,
        repo: context.repo.repo,
        issue_number: issueNumber,
        headers: { "X-GitHub-Api-Version": FIELD_API_VERSION },
        issue_field_values: [{ field_id: numericFieldId, value: targetOption.name }],
      });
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
    existingWorkStatusNode ? UPDATE_ISSUE_FIELD_MUTATION : CREATE_ISSUE_FIELD_MUTATION,
    { issueId, fieldId: workStatusField.id, optionId: targetOption.id },
  );
  return {
    updated: true,
    mechanism: existingWorkStatusNode ? "graphql-update" : "graphql-create",
    value: targetOption.name,
  };
}

async function removeBuildLabel({ github, context, core, issueNumber }) {
  try {
    await github.rest.issues.removeLabel({
      ...context.repo,
      issue_number: issueNumber,
      name: RUN_IMPLEMENT_LABEL,
    });
    return "removed";
  } catch (error) {
    if (error?.status === 404) return "absent";
    core?.warning?.(
      `Could not remove the label ${RUN_IMPLEMENT_LABEL} from issue #${issueNumber}: ${error?.message || error}`,
    );
    return "failed";
  }
}

export async function parkIssue(options) {
  const buildLabel = await removeBuildLabel(options);
  return { ...(await safeTransitionWorkStatus(options)), buildLabel };
}

function describeBuildLabel(transition) {
  if (transition?.buildLabel === "failed") {
    return `Could not remove the label \`${RUN_IMPLEMENT_LABEL}\`. Remove it by hand, or this issue is built again.`;
  }
  if (!transition?.buildLabel) return "";
  return `This issue is not built again until somebody adds the label \`${RUN_IMPLEMENT_LABEL}\`.`;
}

export async function safeTransitionWorkStatus({
  github,
  context,
  core,
  issueNumber,
  targetOptionName,
}) {
  try {
    return await transitionWorkStatus({ github, context, core, issueNumber, targetOptionName });
  } catch (error) {
    core?.warning?.(
      `Could not transition issue #${issueNumber} Work status to ${targetOptionName}: ${error?.message || error}`,
    );
    return { updated: false, reason: "transition-error", value: "" };
  }
}

function describeFailureTransition(targetWorkStatus, workStatusTransition) {
  let transitionLine = "";
  if (targetWorkStatus) {
    if (workStatusTransition?.reason === `already-${targetWorkStatus}`) {
      transitionLine = `\`Work status\` is already \`${targetWorkStatus}\`; leaving this issue parked.`;
    } else if (workStatusTransition?.reason === "transition-error") {
      transitionLine = `Could not transition \`Work status\` to \`${targetWorkStatus}\` due to an API error; the failure marker prevents automatic re-queuing.`;
    } else if (workStatusTransition && !workStatusTransition.updated) {
      transitionLine = `Could not transition \`Work status\` to \`${targetWorkStatus}\` because the repository field or option is unavailable.`;
    } else {
      transitionLine = `Transitioned \`Work status\` to \`${targetWorkStatus}\`.`;
    }
  }

  return transitionLine;
}
