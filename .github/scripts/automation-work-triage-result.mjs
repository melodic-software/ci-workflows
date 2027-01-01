import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { hasTrustedOrgAuthor } from "./automation-work-triage-plan.mjs";
import { BACKLOG_STATUS, setTodoStatus } from "./issue-status.mjs";
import { assignPerson, chooseNeededPerson } from "./needed-person.mjs";

const NOTHING = { kind: "none" };
const needsPerson = (ask) => ({ kind: "person", ask });
const ORDER_BY_LABEL = `add the label ${RUN_IMPLEMENT_LABEL}`;

export function decideTriageResult({ data, env, investigation, conwipAdmitted }) {
  if (env.SCOPE_EXCLUDED === "true" || investigation.isAllowed) return NOTHING;
  if (env.HELD === "true") {
    return {
      kind: "held",
      note: "A hold label is on this issue. Nothing starts until it is removed.",
    };
  }
  if (!hasTrustedOrgAuthor(env)) {
    return needsPerson(`decide whether this issue goes ahead. To order it, ${ORDER_BY_LABEL}.`);
  }
  if (env.TRIAGE_ADMITTED !== "true") {
    const missing = env.TRIAGE_ADMISSION_REASON || "acceptance criteria or the steps of the bug";
    return needsPerson(`add to the issue: ${missing}`);
  }
  if (data.needs_human) return needsPerson("answer the escalation above.");
  if (data.issue_type === "Feature") {
    return { kind: "label", note: `To order this feature, ${ORDER_BY_LABEL}.` };
  }
  if (conwipAdmitted) return { kind: "ready" };
  return needsPerson(
    `add what makes this narrow, with unambiguous acceptance criteria, or ${ORDER_BY_LABEL} to order it.`,
  );
}

export function restoreTodoStatus(options) {
  return setTodoStatus({ ...options, onlyFrom: BACKLOG_STATUS });
}

async function assignForTriage(options, ask) {
  const { github, context, core, env, issueNumber } = options;
  try {
    const { data: issue } = await github.rest.issues.get({
      ...context.repo,
      issue_number: issueNumber,
    });
    if (issue.state === "closed") return { saved: true };
    const trustedList = readTrustedList(env, (message) => core?.warning?.(message));
    const login = chooseNeededPerson(issue.user, trustedList);
    if (login && (await assignPerson({ ...options, login }))) {
      return { saved: true, line: `Needed from ${login}: ${ask}` };
    }
  } catch (error) {
    core?.warning?.(
      `Could not read issue #${issueNumber} to assign a person: ${error?.message || error}`,
    );
  }
  return { saved: false, line: `Needed from a person, and nobody was assigned: ${ask}` };
}

/** `saved: false` makes the next run triage the issue again. */
export async function applyTriageResult(options, result) {
  if (result.kind === "person") return assignForTriage(options, result.ask);
  if (result.kind === "ready") {
    if ((await restoreTodoStatus(options)) !== "unset") return { saved: true };
    return {
      saved: false,
      line: "This issue is ready, but its status could not be set to Todo; next run will retry",
    };
  }
  return { saved: result.kind !== "held", line: result.note };
}
