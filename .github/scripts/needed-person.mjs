export async function assignPerson({ github, context, core, issueNumber, login }) {
  try {
    const { data } = await github.rest.issues.addAssignees({
      ...context.repo,
      issue_number: issueNumber,
      assignees: [login],
    });
    // Why: GitHub drops an assignee without access and still answers with success.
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
