import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

import { setTodoStatus } from "../../scripts/issue-status.mjs";
import { chooseNeededPerson } from "../../scripts/needed-person.mjs";
import { readTrustedList } from "../check-trusted-trigger/trusted-actors.mjs";

export async function removeBuildLabel({ github, context, core, issueNumber }) {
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

export async function readBuildLabelAdditions({ github, context, core, issueNumber }) {
  try {
    const events = await github.paginate(github.rest.issues.listEvents, {
      ...context.repo,
      issue_number: issueNumber,
      per_page: 100,
    });
    return events.filter(
      ({ event, label }) => event === "labeled" && label?.name === RUN_IMPLEMENT_LABEL,
    );
  } catch (error) {
    core?.warning?.(
      `Could not read who added ${RUN_IMPLEMENT_LABEL}, and when, to issue #${issueNumber}: ${error?.message || error}`,
    );
    return [];
  }
}

async function readStarter(options) {
  if (options.context.eventName === "workflow_dispatch") return options.context.payload?.sender;
  return (await readBuildLabelAdditions(options)).at(-1)?.actor;
}

async function assignNeededPerson(options) {
  const { github, context, core, env, issueNumber } = options;
  const trustedList = readTrustedList(env, (message) => core?.warning?.(message));
  const login = chooseNeededPerson(await readStarter(options), trustedList);
  if (!login) return { outcome: "nobody", login };
  try {
    const { data } = await github.rest.issues.addAssignees({
      ...context.repo,
      issue_number: issueNumber,
      assignees: [login],
    });
    // Why: GitHub drops an assignee without access and still answers with success.
    const assigned = data.assignees.some(
      (assignee) => assignee.login.toLowerCase() === login.toLowerCase(),
    );
    if (assigned) return { outcome: "assigned", login };
    core?.warning?.(`GitHub did not assign ${login} to issue #${issueNumber}.`);
  } catch (error) {
    core?.warning?.(
      `Could not assign ${login} to issue #${issueNumber}: ${error?.message || error}`,
    );
  }
  return { outcome: "failed", login };
}

export async function parkIssue(options) {
  const { needsPerson } = options;
  const buildLabel = needsPerson ? await removeBuildLabel(options) : undefined;
  const status = await setTodoStatus(options);
  const assignment =
    needsPerson && status !== "closed" ? await assignNeededPerson(options) : undefined;
  return { buildLabel, status, assignment };
}
