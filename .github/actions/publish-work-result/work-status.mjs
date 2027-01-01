import { DEFAULT_MAX_FAILURE_ATTEMPTS } from "#automation-core/capabilities/work-admission";
import { RUN_IMPLEMENT_LABEL, STATUS_FIELD_PLACEHOLDER } from "#automation-core/work-tracking";

import { TODO_STATUS } from "../../scripts/issue-status.mjs";

export const OUTCOME_COMMENT_MARKER = "<!-- automation-work-outcome -->";
export const CHECKPOINT_COMMENT_MARKER = "<!-- automation-checkpoint:v1 -->";
export const REJECTED_REASON_PREFIX = "Nothing was pushed: ";
export const RATE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000;
export const INFRA_FIRST_COOLDOWN_MS = 30 * 60 * 1000;
export const INFRA_ESCALATED_COOLDOWN_MS = 2 * 60 * 60 * 1000;
export const INFRA_ESCALATION_ATTEMPT_THRESHOLD = 2;

const ADD_AGAIN = `add the label \`${RUN_IMPLEMENT_LABEL}\` again.`;
const REMOVE_AND_ADD = `remove the label \`${RUN_IMPLEMENT_LABEL}\` and add it again.`;

export const HARNESS_PROBLEM_STATUS = "harness-problem";

const ALLOWED_WORK_STATUSES = new Set([
  "ready",
  "already-fixed",
  "needs-human",
  HARNESS_PROBLEM_STATUS,
  "blocked",
  "skipped",
]);

export function normalizeWorkStatus(raw) {
  const value = String(raw || "").trim();
  return ALLOWED_WORK_STATUSES.has(value) ? value : "needs-human";
}

export {
  normalizeFailureClass,
  parseFailureMarkers,
} from "../../scripts/work-failure-markers.mjs";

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

export const isBuildLabelLeft = (stop) => stop?.buildLabel === "failed";

export function buildLabelLeftComment({ status, stop }) {
  const marker = formatFailureMarker({
    failureClass: status,
    attempt: DEFAULT_MAX_FAILURE_ATTEMPTS,
  });
  return `${marker}\n${describeBuildLabel(stop)}\n`;
}

export function buildIssueOutcomeComment({
  status,
  slotId,
  summary,
  escalationReason,
  verificationCommands,
  runUrl,
  stop,
  problemLines = [],
}) {
  const safeStatus = sanitizeCommentText(status) || "needs-human";
  const heading =
    {
      "already-fixed": "### Automation Work: Already Fixed",
      [HARNESS_PROBLEM_STATUS]: "### Automation Work: Stopped by a Harness Problem",
    }[safeStatus] ?? `### Automation Work: Escalated (${safeStatus})`;
  const actionLines =
    safeStatus === "already-fixed"
      ? ["Closing this issue as completed because the fix is already present."]
      : [...describeStop(stop), isBuildLabelLeft(stop) ? "" : describeBuildLabel(stop)].filter(
          Boolean,
        );

  const lines = [
    OUTCOME_COMMENT_MARKER,
    heading,
    "",
    `- **Status:** \`${safeStatus}\``,
    `- **Slot:** \`${slotId || "none"}\``,
  ];
  if (runUrl) lines.push(`- **Run:** ${runUrl}`);
  for (const line of actionLines) lines.push("", line);
  lines.push(...problemLines);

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

const formatStoppedOrderMarker = (code) => `<!-- automation-work-stopped reason=${code} -->`;

export const isOrderReportedStopped = (botComments, code) =>
  botComments.some((body) => body.includes(formatStoppedOrderMarker(code)));

export function buildStoppedOrderComment({ code, why, nextStep, statusField, runUrl }) {
  const fieldName = statusField.replaceAll(/[`\r\n]/gu, " ");
  const lines = [
    formatStoppedOrderMarker(code),
    `### Automation Work: Not Started (${code})`,
    "",
    `- **Reason:** ${why}`,
    `- **Next Step:** ${nextStep.replaceAll(STATUS_FIELD_PLACEHOLDER, fieldName)}`,
  ];
  if (runUrl) lines.push(`- **Run:** ${runUrl}`);
  lines.push("", `To order the build of this issue again, ${REMOVE_AND_ADD}`);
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
  needsPerson,
  stop,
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
    if (needsPerson) {
      heading = "### Automation Work: Exhausted maxTurns Budget (Needs Review)";
      detailLine =
        "Work implementation exhausted its `maxTurns` budget without producing a completed patch. Audit whether `maxTurns` is undersized for this task or split the issue into smaller work items before re-queuing.";
    } else {
      heading = "### Automation Work: maxTurns Reached With WIP Checkpoint";
      detailLine = `Work implementation hit its \`maxTurns\` budget on attempt ${attempt} and saved a resumable WIP checkpoint. Cooling down until \`${nextAfter}\` before automatic continuation.`;
    }
  } else if (failureClass === "rate-limit") {
    heading = "### Automation Work: Rate-Limited (Cooldown)";
    detailLine = `Work implementation hit a provider rate limit. Cooling down until \`${nextAfter}\` before retrying.`;
  } else if (needsPerson) {
    heading = `### Automation Work: Circuit Breaker Escalated (${failureClass})`;
    detailLine = `Work implementation failed on attempt ${attempt} (${failureClass}) with cooldown until \`${nextAfter}\`.`;
  }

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
  for (const line of describeStop(stop)) lines.push("", line);
  if (isBuildLabelLeft(stop)) {
    lines.push("", `Could not remove the label \`${RUN_IMPLEMENT_LABEL}\`.`);
  }
  if (needsPerson) lines.push("", describeRetry(stop));
  return `${lines.join("\n")}\n`;
}

function describeRetry(stop) {
  const step = isBuildLabelLeft(stop) ? REMOVE_AND_ADD : ADD_AGAIN;
  return `After repeated failures, this issue waits for a person. To try once more, ${step}`;
}

function describeBuildLabel(stop) {
  if (isBuildLabelLeft(stop)) {
    return `Could not remove the label \`${RUN_IMPLEMENT_LABEL}\`. This issue is not built again by itself. To start it, ${REMOVE_AND_ADD}`;
  }
  if (!stop?.buildLabel) return "";
  return `This issue is not built again until somebody adds the label \`${RUN_IMPLEMENT_LABEL}\`.`;
}

function describeStop({ status, assignment } = {}) {
  const statusLine = {
    set: `Set the status of this issue to \`${TODO_STATUS}\`.`,
    unset: `Could not set the status of this issue to \`${TODO_STATUS}\`.`,
    closed: "This issue is closed, so its status is unchanged.",
  }[status];
  const assignmentLine = {
    assigned: `Assigned \`${assignment?.login}\`.`,
    failed: `Could not assign \`${assignment?.login}\`.`,
    nobody:
      "Nobody is assigned: the list of trusted accounts does not give exactly one person to choose.",
  }[assignment?.outcome];
  return [statusLine, assignmentLine].filter(Boolean);
}
