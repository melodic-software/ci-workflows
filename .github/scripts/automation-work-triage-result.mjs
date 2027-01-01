import { renderActionRequiredComment } from "#automation-core/capabilities/work-triage";
import { readTextRules } from "#automation-core/text-rules";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { findRequest, pinRequest, unpinRequest } from "./action-required.mjs";
import { BACKLOG_STATUS, DRAFT_STATUS, setOpenIssueStatus, TODO_STATUS } from "./issue-status.mjs";
import { assignPerson, chooseNeededPerson, removeOwnAssignments } from "./needed-person.mjs";

const RETRY = "The warning above names the cause. Fix: run this job again.";

async function requireStatus(options, status, onlyFrom) {
  if ((await setOpenIssueStatus({ ...options, onlyFrom }, status)) === "unset") {
    throw new Error(
      `The status of issue #${options.issueNumber} could not be set to ${status}. ${RETRY}`,
    );
  }
}

export const restoreTodoStatus = (options) => requireStatus(options, TODO_STATUS, [BACKLOG_STATUS]);

async function askPerson(options, items) {
  const { github, context, core, env, issueNumber } = options;
  const { data: issue } = await github.rest.issues.get({
    ...context.repo,
    issue_number: issueNumber,
  });
  if (issue.state === "closed") return;
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const login = chooseNeededPerson(issue.user, trustedList);
  if (!login) {
    throw new Error(
      `Issue #${issueNumber} needs a person, and the trusted list of melodic-software/standards names nobody to ask. Fix: list exactly one person there, or the author of the issue.`,
    );
  }
  const rules = readTextRules(env.STANDARDS_DIR).actionRequired;
  const body = renderActionRequiredComment({ login, items, rules });
  await requireStatus(options, DRAFT_STATUS);
  await pinRequest(options, body);
  if (!(await assignPerson({ ...options, login }))) {
    throw new Error(`${login} could not be assigned to issue #${issueNumber}. ${RETRY}`);
  }
}

export async function endRequest(options, status) {
  if (!(await findRequest(options))) return false;
  await removeOwnAssignments(options);
  if (status) await requireStatus(options, status, [BACKLOG_STATUS, DRAFT_STATUS]);
  await unpinRequest(options);
  return true;
}

export async function applyTriageResult(options, { kind, items }) {
  if (kind === "held") return;
  if (kind === "person") {
    await askPerson(options, items);
    return;
  }
  const isReady = kind === "ready";
  const wasAsked = await endRequest(options, isReady ? TODO_STATUS : BACKLOG_STATUS);
  if (isReady && !wasAsked) await restoreTodoStatus(options);
}
