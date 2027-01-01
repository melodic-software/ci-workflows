const LANES_APP_LOGIN = "melodic-automation-lanes[bot]";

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
    core?.warning?.(`GitHub did not assign ${login} to issue #${issueNumber}.`);
  } catch (error) {
    core?.warning?.(
      `Could not assign ${login} to issue #${issueNumber}: ${error?.message || error}`,
    );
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

async function readOwnAssignees({ github, context, issueNumber }) {
  const request = { ...context.repo, issue_number: issueNumber };
  const { data: issue } = await github.rest.issues.get(request);
  if (!issue.assignees?.length) return [];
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

export async function removeOwnAssignments(options) {
  const { github, context, issueNumber } = options;
  const assignees = await readOwnAssignees(options);
  if (assignees.length === 0) return;
  const { data } = await github.rest.issues.removeAssignees({
    ...context.repo,
    issue_number: issueNumber,
    assignees,
  });
  const left = assignees.filter((login) => data.assignees.some((a) => a.login === login));
  if (left.length > 0) {
    throw new Error(`GitHub did not unassign ${left.join(", ")} from issue #${issueNumber}.`);
  }
}
