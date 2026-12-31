import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

import { setTodoStatus } from "../../scripts/issue-status.mjs";
import { assignPerson, chooseNeededPerson } from "../../scripts/needed-person.mjs";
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

async function readStarter({ github, context, core, issueNumber }) {
  if (context.eventName === "workflow_dispatch") return context.payload?.sender;
  try {
    const events = await github.paginate(github.rest.issues.listEvents, {
      ...context.repo,
      issue_number: issueNumber,
      per_page: 100,
    });
    return events.findLast(
      ({ event, label }) => event === "labeled" && label?.name === RUN_IMPLEMENT_LABEL,
    )?.actor;
  } catch (error) {
    core?.warning?.(
      `Could not read who added ${RUN_IMPLEMENT_LABEL} to issue #${issueNumber}: ${error?.message || error}`,
    );
    return undefined;
  }
}

async function assignNeededPerson(options) {
  const { core, env } = options;
  const trustedList = readTrustedList(env, (message) => core?.warning?.(message));
  const login = chooseNeededPerson(await readStarter(options), trustedList);
  if (!login) return { outcome: "nobody", login };
  const assigned = await assignPerson({ ...options, login });
  return { outcome: assigned ? "assigned" : "failed", login };
}

export async function parkIssue(options) {
  const { needsPerson } = options;
  const buildLabel = needsPerson ? await removeBuildLabel(options) : undefined;
  const status = await setTodoStatus(options);
  const assignment =
    needsPerson && status !== "closed" ? await assignNeededPerson(options) : undefined;
  return { buildLabel, status, assignment };
}
