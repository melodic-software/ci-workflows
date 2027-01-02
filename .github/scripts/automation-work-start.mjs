import process from "node:process";

import { setInProgressStatus, setTodoStatus } from "./issue-status.mjs";
import { endOwnAssignments } from "./needed-person.mjs";

async function removeOwnAssignments(options) {
  const { github, context, core, issueNumber } = options;
  try {
    const { data: issue } = await github.rest.issues.get({
      ...context.repo,
      issue_number: issueNumber,
    });
    if (issue.state === "closed") return;
    await endOwnAssignments({ ...options, assignees: issue.assignees ?? [] });
  } catch (error) {
    core.warning(`Could not unassign issue #${issueNumber}: ${error?.message || error}`);
  }
}

export async function startWorkIssue({ github, context, core, env = process.env }) {
  const options = { github, context, core, issueNumber: Number(env.SELECTED_ISSUE) };
  if ((await setInProgressStatus(options)) !== "closed") await removeOwnAssignments(options);
}

export async function returnCancelledWorkIssue({ github, context, core, env = process.env }) {
  await setTodoStatus({ github, context, core, issueNumber: Number(env.SELECTED_ISSUE) });
}
