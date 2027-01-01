import { isTrustedAutomationBotComment, listIssueComments } from "#automation-core/code-hosting";
import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

import { setTodoStatus } from "../../scripts/issue-status.mjs";
import { assignPerson, chooseNeededPerson } from "../../scripts/needed-person.mjs";
import { commentsSinceBuildLabel } from "../../scripts/work-failure-markers.mjs";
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

async function readBuildLabelAdditions({ github, context, core, issueNumber }) {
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

export async function readBotCommentsOnOrder({ github, context, core, issueNumber }) {
  const comments = await listIssueComments({ github, repo: context.repo, issueNumber });
  const additions = await readBuildLabelAdditions({ github, context, core, issueNumber });
  return commentsSinceBuildLabel(comments, additions)
    .filter((comment) => isTrustedAutomationBotComment(comment))
    .map((comment) => comment.body || "");
}

async function readStarter(options) {
  if (options.context.eventName === "workflow_dispatch") return options.context.payload?.sender;
  return (await readBuildLabelAdditions(options)).at(-1)?.actor;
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
  const { needsPerson, isFinal = needsPerson } = options;
  const buildLabel = isFinal ? await removeBuildLabel(options) : undefined;
  const status = await setTodoStatus(options);
  const assignment =
    needsPerson && status !== "closed" ? await assignNeededPerson(options) : undefined;
  return { buildLabel, status, assignment };
}
