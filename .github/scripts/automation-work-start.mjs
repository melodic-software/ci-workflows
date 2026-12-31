import process from "node:process";

import { setInProgressStatus, setTodoStatus } from "./issue-status.mjs";

const LANES_APP_LOGIN = "melodic-automation-lanes[bot]";

// Why: in an `assigned` issue event, `actor` is the assigned account and `assigner` made the assignment.
async function readOwnAssignees({ github, context, issueNumber }) {
  const request = { ...context.repo, issue_number: issueNumber };
  const { data: issue } = await github.rest.issues.get(request);
  if (issue.state === "closed" || !issue.assignees?.length) return [];
  const events = await github.paginate(github.rest.issues.listEvents, {
    ...request,
    per_page: 100,
  });
  return issue.assignees
    .map(({ login }) => login)
    .filter((login) => {
      const latest = events.findLast(
        ({ event, assignee }) => event === "assigned" && assignee?.login === login,
      );
      return latest?.assigner?.login === LANES_APP_LOGIN;
    });
}

async function removeOwnAssignments(options) {
  const { github, context, core, issueNumber } = options;
  try {
    const assignees = await readOwnAssignees(options);
    if (assignees.length === 0) return;
    const { data } = await github.rest.issues.removeAssignees({
      ...context.repo,
      issue_number: issueNumber,
      assignees,
    });
    // Why: GitHub ignores a removal it does not allow and still answers with success.
    const left = assignees.filter((login) => data.assignees.some((a) => a.login === login));
    if (left.length > 0) {
      core.warning(`GitHub did not unassign ${left.join(", ")} from issue #${issueNumber}.`);
    }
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
