import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";

export async function assignPerson({ github, context, core, issueNumber, login }) {
  try {
    const { data } = await github.rest.issues.addAssignees({
      ...context.repo,
      issue_number: issueNumber,
      assignees: [login],
    });
    if (data.assignees.some((assignee) => assignee.login.toLowerCase() === login.toLowerCase())) {
      return true;
    }
    core?.warning?.(`GitHub did not assign ${login} to #${issueNumber}.`);
  } catch (error) {
    core?.warning?.(`Could not assign ${login} to #${issueNumber}: ${error?.message || error}`);
  }
  return false;
}

/**
 * The login to assign when a person is needed: the account itself if it is a listed person,
 * otherwise the only listed person, otherwise none.
 */
export function chooseNeededPerson(account, { humans, logins }) {
  if (account && humans.has(account.id)) return account.login;
  if (humans.size !== 1) return "";
  const [onlyId] = humans;
  return [...logins].find(([, id]) => id === onlyId)?.[0] ?? "";
}

/** Ends the assignments that our automation made. An assignment by a person stays. */
export async function endOwnAssignments({ github, context, core, issueNumber, assignees }) {
  if (assignees.length === 0) return;
  const request = { ...context.repo, issue_number: issueNumber };
  const events = await github.paginate(github.rest.issues.listEvents, {
    ...request,
    per_page: 100,
  });
  const isOwn = ({ login }) =>
    isTrustedAutomationBotComment({
      user: events.findLast(
        ({ event, assignee }) => event === "assigned" && assignee?.login === login,
      )?.assigner,
    });
  const own = assignees.filter(isOwn).map(({ login }) => login);
  if (own.length === 0) return;
  const { data } = await github.rest.issues.removeAssignees({ ...request, assignees: own });
  const left = own.filter((login) => data.assignees.some((assignee) => assignee.login === login));
  if (left.length > 0) {
    core.warning(`GitHub did not unassign ${left.join(", ")} from #${issueNumber}.`);
  }
}
