import process from "node:process";

import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";
import { PR_LABELS } from "#automation-core/work-tracking";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { isFreshOpenHead, PIPELINE_OUTCOME } from "./automation-pr-review-holds.mjs";
import { findLabel } from "./automation-pr-review-label-state.mjs";
import { assignPerson, chooseNeededPerson } from "./needed-person.mjs";

const ENDING_OUTCOMES = new Set([PIPELINE_OUTCOME.PASS, PIPELINE_OUTCOME.FAIL]);

async function readPullRequest({ github, context, issueNumber }) {
  const { data } = await github.rest.pulls.get({ ...context.repo, pull_number: issueNumber });
  return data;
}

async function assignNeededPerson({ env, pr, ...target }) {
  const { core, issueNumber } = target;
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const login = chooseNeededPerson(pr.user, trustedList);
  if (!login) {
    core.warning(
      `Nobody was assigned to #${issueNumber}: its author is not a listed person, and the trusted-actor list does not name exactly one person.`,
    );
    return;
  }
  const isAssigned = pr.assignees.some(
    (assignee) => assignee.login.toLowerCase() === login.toLowerCase(),
  );
  if (!isAssigned) await assignPerson({ ...target, login });
}

const wasAssignedByAutomation = (events, { id }) =>
  isTrustedAutomationBotComment({
    user: events.findLast(({ event, assignee }) => event === "assigned" && assignee?.id === id)
      ?.actor,
  });

async function endAssignment({ github, context, core, issueNumber, pr }) {
  if (pr.assignees.length === 0 || findLabel(pr, PR_LABELS.NEEDS_HUMAN)) return;
  const events = await github.paginate(github.rest.issues.listEventsForTimeline, {
    ...context.repo,
    issue_number: issueNumber,
    per_page: 100,
  });
  const logins = pr.assignees
    .filter((assignee) => wasAssignedByAutomation(events, assignee))
    .map(({ login }) => login);
  if (logins.length === 0) return;
  await github.rest.issues.removeAssignees({
    ...context.repo,
    issue_number: issueNumber,
    assignees: logins,
  });
  core.info(`Ended the assignment of ${logins.join(", ")} to #${issueNumber}.`);
}

async function warnOnFailure({ core, issueNumber }, update) {
  try {
    await update();
  } catch (error) {
    core.warning(
      `Could not update the assigned person of #${issueNumber}: ${error?.message || error}`,
    );
  }
}

export async function updateReviewAssignment({ env, livePr, outcome, hold, ...target }) {
  const asksPerson = outcome === PIPELINE_OUTCOME.HOLD && hold !== null;
  const endsQuestion = ENDING_OUTCOMES.has(outcome) && hold === null;
  if (!asksPerson && !endsQuestion) return;
  await warnOnFailure(target, async () => {
    if (endsQuestion && livePr?.assignees.length === 0) return;
    const pr = await readPullRequest(target);
    const headSha = String(env.HEAD_SHA || "").toLowerCase();
    if (!isFreshOpenHead(pr, headSha)) return;
    await (asksPerson
      ? assignNeededPerson({ ...target, env, pr })
      : endAssignment({ ...target, pr }));
  });
}

export async function endAnsweredAssignment({ github, context, core, env = process.env }) {
  const target = { github, context, core, issueNumber: Number(env.PR_NUMBER) };
  await warnOnFailure(target, async () =>
    endAssignment({ ...target, pr: await readPullRequest(target) }),
  );
}
