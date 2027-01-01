import process from "node:process";

import { unpinRequest } from "./action-required.mjs";
import { setInProgressStatus, setTodoStatus } from "./issue-status.mjs";
import { removeOwnAssignments } from "./needed-person.mjs";

async function endRequestForStart(options) {
  for (const end of [removeOwnAssignments, unpinRequest]) {
    try {
      await end(options);
    } catch (error) {
      options.core.warning(error?.message || String(error));
    }
  }
}

export async function startWorkIssue({ github, context, core, env = process.env }) {
  const options = { github, context, core, issueNumber: Number(env.SELECTED_ISSUE) };
  if ((await setInProgressStatus(options)) !== "closed") await endRequestForStart(options);
}

export async function returnCancelledWorkIssue({ github, context, core, env = process.env }) {
  await setTodoStatus({ github, context, core, issueNumber: Number(env.SELECTED_ISSUE) });
}
